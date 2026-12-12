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
