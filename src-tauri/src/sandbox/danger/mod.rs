mod destructive;
mod obfuscation;
mod paths;
// 危险命令检测：按 shell 片段/命令位置匹配，避免 "echo confirm" 之类的误报。
// 覆盖删除文件、磁盘/系统破坏、远程脚本直接执行等场景。

mod lexer;
mod rules;
mod wrappers;

pub fn needs_delete_confirmation(command: &str) -> bool {
    rules::needs_delete_confirmation_inner(command, 0)
}

#[derive(serde::Serialize)]
pub struct Classification {
    pub level: String,
    pub reason: Option<String>,
}

pub fn classify_command(command: &str) -> Classification {
    if needs_delete_confirmation(command) {
        Classification {
            level: "confirm".into(),
            reason: Some("该命令可能删除文件或破坏系统，需要用户确认后执行。".into()),
        }
    } else {
        Classification { level: "allow".into(), reason: None }
    }
}
