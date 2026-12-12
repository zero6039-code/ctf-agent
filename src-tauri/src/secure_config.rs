    use tauri::{AppHandle, Manager};
    use serde::{Deserialize, Serialize};
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    use rand::RngCore;
    use std::path::{Path, PathBuf};

#[cfg_attr(not(any(target_os = "windows", target_os = "macos")), allow(dead_code))]
    const KEYRING_SERVICE: &str = "com.keane.ctf-agent-app";
#[cfg_attr(not(any(target_os = "windows", target_os = "macos")), allow(dead_code))]
    const KEYRING_USER: &str = "config-master-key";
    const MASTER_KEY_FILE: &str = "master.key";
    const MASTER_META_FILE: &str = "master.key.meta";
    const ENVELOPE_VERSION: u8 = 1;

    #[derive(Serialize, Deserialize)]
    pub struct Envelope {
        pub v: u8,
        pub alg: String,
        pub nonce: String,
        pub data: String,
    }

    pub fn as_envelope(content: &str) -> Option<Envelope> {
        let value: serde_json::Value = serde_json::from_str(content).ok()?;
        if value.get("v")?.as_u64()? != ENVELOPE_VERSION as u64 {
            return None;
        }
        if value.get("alg")?.as_str()? != "A256GCM" {
            return None;
        }
        serde_json::from_value(value).ok()
    }

    fn random_key() -> [u8; 32] {
        let mut key = [0u8; 32];
        let mut rng = rand::rngs::OsRng;
        rng.fill_bytes(&mut key);
        key
    }

    fn random_nonce() -> [u8; 12] {
        let mut nonce = [0u8; 12];
        let mut rng = rand::rngs::OsRng;
        rng.fill_bytes(&mut nonce);
        nonce
    }

    fn local_key_dir(app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| format!("无法获取本地数据目录: {}", e))?;
        if !dir.exists() {
            std::fs::create_dir_all(&dir).map_err(|e| format!("创建本地数据目录失败: {}", e))?;
        }
        Ok(dir)
    }

    pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            use std::os::unix::fs::PermissionsExt;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(path)
                .map_err(|e| format!("写入 {} 失败: {}", path.display(), e))?;
            file.write_all(bytes)
                .map_err(|e| format!("写入 {} 失败: {}", path.display(), e))?;
            let _ = file.sync_all();
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        #[cfg(not(unix))]
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(path)
                .map_err(|e| format!("写入 {} 失败: {}", path.display(), e))?;
            file.write_all(bytes)
                .map_err(|e| format!("写入 {} 失败: {}", path.display(), e))?;
            let _ = file.sync_all();
        }
        Ok(())
    }

    pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
        let file_name = path
            .file_name()
            .map(|name| format!("{}.tmp", name.to_string_lossy()))
            .unwrap_or_else(|| "config.tmp".to_string());
        let tmp = path.with_file_name(file_name);
        write_private(&tmp, bytes)?;
        match std::fs::rename(&tmp, path) {
            Ok(()) => Ok(()),
            Err(first_err) => {
                #[cfg(windows)]
                {
                    let _ = std::fs::remove_file(path);
                    if let Err(second_err) = std::fs::rename(&tmp, path) {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(format!("保存配置失败: {} / {}", first_err, second_err));
                    }
                    Ok(())
                }
                #[cfg(not(windows))]
                {
                    let _ = std::fs::remove_file(&tmp);
                    Err(format!("保存配置失败: {}", first_err))
                }
            }
        }
    }

    fn read_key_file(path: &Path) -> Result<[u8; 32], String> {
        let bytes = std::fs::read(path).map_err(|e| format!("读取 master key 失败: {}", e))?;
        if bytes.len() != 32 {
            return Err("master key 文件损坏（长度不是 32 字节）".into());
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        Ok(key)
    }

    fn file_master_key(app: &AppHandle) -> Result<[u8; 32], String> {
        let path = local_key_dir(app)?.join(MASTER_KEY_FILE);
        if path.exists() {
            return read_key_file(&path);
        }
        let key = random_key();
        write_private(&path, &key)?;
        Ok(key)
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn keyring_master_key() -> Result<[u8; 32], String> {
        use keyring::Entry;
        let entry = Entry::new(KEYRING_SERVICE, KEYRING_USER)
            .map_err(|e| format!("访问系统密钥库失败: {}", e))?;
        match entry.get_password() {
            Ok(encoded) => {
                let bytes = B64
                    .decode(encoded.trim())
                    .map_err(|e| format!("密钥库内容解码失败: {}", e))?;
                if bytes.len() != 32 {
                    return Err("系统密钥库中的 master key 长度不是 32 字节".into());
                }
                let mut key = [0u8; 32];
                key.copy_from_slice(&bytes);
                Ok(key)
            }
            Err(keyring::Error::NoEntry) => {
                let key = random_key();
                entry
                    .set_password(&B64.encode(key))
                    .map_err(|e| format!("写入系统密钥库失败: {}", e))?;
                Ok(key)
            }
            Err(e) => Err(format!("读取系统密钥库失败: {}", e)),
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    fn keyring_master_key() -> Result<[u8; 32], String> {
        Err("当前平台未启用系统密钥库".into())
    }

    pub fn master_key(app: &AppHandle) -> Result<[u8; 32], String> {
        // 文件优先，keyring 仅首次迁移（Windows Credential Manager 在 dev 模式下不稳定，禁止作为唯一来源）
        let dir = local_key_dir(app)?;
        let meta_path = dir.join(MASTER_META_FILE);
        let key_path = dir.join(MASTER_KEY_FILE);
        let source = std::fs::read_to_string(&meta_path).unwrap_or_default();
        let source = source.trim().to_string();

        eprintln!("[config] master.key = {}", key_path.display());

        // 1) 文件存在 → 永远优先
        if key_path.exists() {
            return read_key_file(&key_path);
        }

        // 2) meta 声称 file 但文件丢了 → 明确报错，不静默生成新 key
        if source == "file" {
            return Err(format!(
                "master.key 文件丢失（{}），无法解密已有配置；请删除 config.json 或重新输入 API",
                key_path.display()
            ));
        }

        // 3) 首次运行 or meta==keyring 但文件不存在 → 尝试 keyring，成功即迁移落盘
        match keyring_master_key() {
            Ok(key) => {
                write_private(&key_path, &key)?;
                write_private(&meta_path, b"file")?;
                eprintln!("[config] keyring master key 已迁移到本地文件，之后永久复用");
                Ok(key)
            }
            Err(e) => {
                eprintln!(
                    "[config] keyring 不可用（{}），生成新的本地 master.key（旧 config.json 如存在将无法解密）",
                    e
                );
                let key = random_key();
                write_private(&key_path, &key)?;
                write_private(&meta_path, b"file")?;
                Ok(key)
            }
        }
    }

    pub fn encrypt(app: &AppHandle, plaintext: &str) -> Result<String, String> {
        let key = master_key(app)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| "初始化加密器失败（key 长度错误）".to_string())?;
        let nonce = random_nonce();
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
            .map_err(|_| "加密配置失败".to_string())?;
        let envelope = Envelope {
            v: ENVELOPE_VERSION,
            alg: "A256GCM".into(),
            nonce: B64.encode(nonce),
            data: B64.encode(ciphertext),
        };
        serde_json::to_string(&envelope).map_err(|e| format!("序列化加密配置失败: {}", e))
    }

    pub fn decrypt(app: &AppHandle, envelope: &Envelope) -> Result<String, String> {
        let key = master_key(app)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| "初始化加密器失败（key 长度错误）".to_string())?;
        let nonce = B64
            .decode(envelope.nonce.trim())
            .map_err(|e| format!("nonce 解码失败: {}", e))?;
        if nonce.len() != 12 {
            return Err("nonce 长度错误".into());
        }
        let data = B64
            .decode(envelope.data.trim())
            .map_err(|e| format!("密文解码失败: {}", e))?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(&nonce), data.as_ref())
            .map_err(|_| "配置解密失败（master key 不匹配或文件已被篡改）".to_string())?;
        String::from_utf8(plaintext).map_err(|e| format!("配置内容不是合法 UTF-8: {}", e))
    }
