use super::paths::is_system_path;

pub(super) fn is_delete_command(cmd: &str) -> bool {
    matches!(
        cmd,
        "rm" | "rmdir" | "unlink" | "shred" | "srm" | "wipe"
            | "del" | "erase" | "rd" | "remove-item" | "ri" | "clear-content"
    )
}

pub(super) fn is_disk_command(cmd: &str) -> bool {
    cmd.starts_with("mkfs")
        || matches!(
            cmd,
            "wipefs" | "fdisk" | "sfdisk" | "cfdisk" | "gdisk" | "sgdisk"
                | "parted" | "mkswap" | "diskpart" | "format" | "clear-disk"
        )
}

pub(super) fn git_subcommand(args: &[String]) -> Option<&str> {
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if matches!(a.as_str(), "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env") {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(a);
    }
    None
}

pub(super) fn recursive_perm_on_system(args: &[String]) -> bool {
    let recursive = args.iter().any(|a| {
        a == "-r" || a == "--recursive"
            || (a.starts_with('-') && !a.starts_with("--") && a[1..].chars().any(|c| c == 'r'))
    });
    if !recursive {
        return false;
    }
    args.iter().filter(|a| !a.starts_with('-')).any(|a| is_system_path(a))
}

pub(super) fn git_is_destructive(args: &[String]) -> bool {
    match git_subcommand(args) {
        Some("clean") => true,
        Some("reset") => args.iter().any(|a| a == "--hard"),
        Some("checkout") => args.iter().any(|a| a == "--" || a == "."),
        _ => false,
    }
}

pub(super) fn find_is_destructive(args: &[String], depth: usize, seg_destr: fn(&[String], usize) -> bool) -> bool {
    for (i, a) in args.iter().enumerate() {
        match a.as_str() {
            "-delete" => return true,
            "-exec" | "-execdir" | "-ok" | "-okdir" => {
                if seg_destr(&args[i + 1..], depth + 1) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

