//! 字符串安全截断工具。
//!
//! Rust 的 `String` 用字节下标切片时，切点必须落在 UTF-8 字符边界上，
//! 否则直接 panic。日志和命令输出里中文占比很高（每个汉字 3 字节），
//! 用 `s[s.len() - N..]` 这种写法迟早会踩到。
//!
//! 这类 panic 发生在**读管道**的后台线程/协程里，后果特别严重：
//! 线程一死就没人继续读子进程的 stdout/stderr，管道缓冲写满后子进程
//! 在写日志时永久阻塞 —— 整个后端卡死，所有工具调用超时，只能重启。

/// 把字节下标向下对齐到最近的 char 边界（不会超过 len）。
pub fn floor_char_boundary(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

/// 取末尾 `keep_bytes` 字节（按 char 边界对齐，不会 panic）。
pub fn tail_bytes(s: &str, keep_bytes: usize) -> &str {
    let start = floor_char_boundary(s, s.len().saturating_sub(keep_bytes));
    &s[start..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_of_ascii() {
        let s = "abcdefghij";
        assert_eq!(tail_bytes(s, 4), "ghij");
    }

    #[test]
    fn tail_of_chinese_does_not_panic() {
        // 每个汉字 3 字节；随便取一个会落在字中间的偏移
        let s = "这是一段很长的中文日志内容用于测试截断";
        for keep in 1..s.len() {
            let out = tail_bytes(s, keep);
            // 只要不 panic 且是合法子串即可
            assert!(s.ends_with(out));
        }
    }

    #[test]
    fn tail_longer_than_input() {
        assert_eq!(tail_bytes("abc", 999), "abc");
    }

    #[test]
    fn tail_zero() {
        // 要保留 0 字节，就是空串
        assert_eq!(tail_bytes("abc", 0), "");
    }

    #[test]
    fn floor_lands_on_boundary() {
        let s = "中"; // 3 字节
        assert_eq!(floor_char_boundary(s, 1), 0);
        assert_eq!(floor_char_boundary(s, 2), 0);
        assert_eq!(floor_char_boundary(s, 3), 3);
    }
}