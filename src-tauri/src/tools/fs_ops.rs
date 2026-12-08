//! 文件类工具：列目录、读、写、改、glob、grep。
//!
//! 全部相对工作区解析；写类工具用 `similar` 算出行数增删，供回合末汇总与前端展示。

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail};
use globset::GlobBuilder;
use regex::RegexBuilder;
use serde_json::Value;
use similar::TextDiff;
use walkdir::WalkDir;

use super::{change, ok, rel, resolve, Ctx};
use crate::types::ToolOutcome;

/// 这些目录不参与遍历：体量大、几乎不会是想搜的目标
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".svn",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".gradle",
    ".cache",
    "coverage",
    ".turbo",
];

const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES: usize = 500;

fn arg_str(input: &Value, key: &str) -> Option<String> {
    input.get(key).and_then(Value::as_str).map(str::to_string)
}

fn arg_i64(input: &Value, key: &str) -> Option<i64> {
    input.get(key).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_u64().map(|x| x as i64))
            .or_else(|| v.as_f64().map(|x| x as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}

fn arg_bool(input: &Value, key: &str) -> Option<bool> {
    input.get(key).and_then(|v| {
        v.as_bool()
            .or_else(|| v.as_str().map(|s| s.eq_ignore_ascii_case("true")))
    })
}

fn skip_entry(entry: &walkdir::DirEntry) -> bool {
    if !entry.file_type().is_dir() {
        return false;
    }
    let name = entry.file_name().to_string_lossy().to_lowercase();
    SKIP_DIRS.contains(&name.as_str())
}

fn walk(root: &Path) -> impl Iterator<Item = walkdir::DirEntry> {
    WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| !skip_entry(e))
        .flatten()
}

fn read_text(abs: &Path) -> anyhow::Result<String> {
    let meta = fs::metadata(abs).map_err(|e| anyhow!("无法读取 {}：{e}", abs.display()))?;
    if meta.is_dir() {
        bail!("{} 是目录，用 list_dir 列它", abs.display());
    }
    if meta.len() as usize > MAX_TEXT_BYTES {
        bail!(
            "{} 有 {} 字节，超过 {} 的直接读取上限；改用 read_file 分段读",
            abs.display(),
            meta.len(),
            MAX_TEXT_BYTES
        );
    }
    let bytes = fs::read(abs)?;
    match String::from_utf8(bytes) {
        Ok(text) => Ok(text.trim_start_matches('\u{feff}').to_string()),
        Err(_) => bail!("{} 不是 UTF-8 编码，读了会是乱码", abs.display()),
    }
}

// ---------------------------------------------------------------- list_dir

pub async fn list_dir(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let raw = arg_str(input, "path").unwrap_or_default();
    let abs = resolve(&ctx.workspace, &raw)?;
    if !abs.exists() {
        bail!("目录不存在：{}", rel(&ctx.workspace, &abs));
    }
    if abs.is_file() {
        return Ok(ok(format!(
            "{} 是文件（{} 字节），用 read_file 读它",
            rel(&ctx.workspace, &abs),
            fs::metadata(&abs).map(|m| m.len()).unwrap_or(0)
        )));
    }

    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    for entry in fs::read_dir(&abs)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            if SKIP_DIRS.contains(&name.to_lowercase().as_str()) {
                continue;
            }
            dirs.push(format!("{name}/"));
        } else {
            files.push(name);
        }
    }
    dirs.sort();
    files.sort();

    let total = dirs.len() + files.len();
    let mut lines: Vec<String> = Vec::new();
    let root_label = {
        let r = rel(&ctx.workspace, &abs);
        if r.is_empty() { ".".to_string() } else { r }
    };
    lines.push(format!("{root_label}/"));
    for d in dirs.iter().take(MAX_LIST_ENTRIES) {
        lines.push(format!("  {d}"));
    }
    for f in files.iter().take(MAX_LIST_ENTRIES.saturating_sub(dirs.len())) {
        lines.push(format!("  {f}"));
    }
    if total > MAX_LIST_ENTRIES {
        lines.push(format!("...共 {total} 项，已省略一部分"));
    }
    if total == 0 {
        lines.push("  (空目录)".into());
    }
    Ok(ok(lines.join("\n")))
}

// ---------------------------------------------------------------- read_file

pub async fn read_file(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let raw = arg_str(input, "path").ok_or_else(|| anyhow!("缺少 path 参数"))?;
    let abs = resolve(&ctx.workspace, &raw)?;
    let text = read_text(&abs)?;

    let total_lines = text.lines().count();
    let offset = arg_i64(input, "offset").unwrap_or(1).max(1) as usize;
    let limit = arg_i64(input, "limit").unwrap_or(400).clamp(1, 4000) as usize;

    if offset > total_lines && total_lines > 0 {
        bail!("offset={offset} 超出文件行数（{total_lines} 行）");
    }

    let shown: Vec<String> = text
        .lines()
        .skip(offset - 1)
        .take(limit)
        .enumerate()
        .map(|(i, line)| format!("{}: {}", offset + i, line))
        .collect();

    let end = offset - 1 + shown.len();
    let mut out = shown.join("\n");
    if total_lines == 0 {
        out.push_str("(空文件)");
    }
    out.push_str(&format!(
        "\n\n[{} 共 {total_lines} 行，本次 {}-{}]",
        rel(&ctx.workspace, &abs),
        offset,
        end
    ));
    if end < total_lines {
        out.push_str(&format!("\n[后面还有，继续用 offset={}", end + 1));
        out.push(']');
    }
    Ok(ok(out))
}

// ---------------------------------------------------------------- diff 与写入

pub fn unified_diff(path: &str, before: &str, after: &str) -> (String, i64, i64) {
    let diff = TextDiff::from_lines(before, after);
    let mut added = 0i64;
    let mut removed = 0i64;
    let mut body = String::new();
    for change in diff.iter_all_changes() {
        let sign = match change.tag() {
            similar::ChangeTag::Delete => {
                removed += 1;
                "-"
            }
            similar::ChangeTag::Insert => {
                added += 1;
                "+"
            }
            similar::ChangeTag::Equal => " ",
        };
        body.push_str(sign);
        body.push_str(change.value().trim_end_matches('\n'));
        body.push('\n');
    }
    if body.len() > 6000 {
        body = format!("{}...\n(差异过长，已截断)", &body[..6000]);
    }
    (format!("--- a/{path}\n+++ b/{path}\n{body}"), added, removed)
}

pub async fn write_file(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let raw = arg_str(input, "path").ok_or_else(|| anyhow!("缺少 path 参数"))?;
    let content = arg_str(input, "content").ok_or_else(|| anyhow!("缺少 content 参数"))?;
    let abs = resolve(&ctx.workspace, &raw)?;
    let rel_path = rel(&ctx.workspace, &abs);

    let before = fs::read_to_string(&abs).unwrap_or_default();
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&abs, content.as_bytes())?;

    let (diff, added, removed) = unified_diff(&rel_path, &before, &content);
    let existed = !before.is_empty();
    let mut out = format!(
        "{} {rel_path}（{} 字节，+{added} / -{removed}）",
        if existed { "已覆写" } else { "已创建" },
        content.len()
    );
    out.push_str("\n\n");
    out.push_str(&diff);

    let mut outcome = ok(out);
    outcome.changes.push(change(rel_path, "write", added, removed));
    Ok(outcome)
}

// ---------------------------------------------------------------- edit_file

/// 在 haystack 里定位 needle。先精确匹配，失败再按「行尾空白不敏感 + 忽略 CRLF」滑窗。
fn find_ranges(hay: &str, needle: &str) -> Vec<(usize, usize)> {
    if needle.is_empty() {
        return Vec::new();
    }
    let mut exact = Vec::new();
    let mut start = 0usize;
    while let Some(pos) = hay[start..].find(needle) {
        let s = start + pos;
        exact.push((s, s + needle.len()));
        start = s + needle.len().max(1);
    }
    if !exact.is_empty() {
        return exact;
    }

    // 容错：按行比较（trim_end），把行块映射回字节区间
    let hay_norm: String = hay.replace("\r\n", "\n");
    let needle_norm: String = needle.replace("\r\n", "\n");
    let hay_lines: Vec<&str> = hay_norm.split('\n').collect();
    let needle_lines: Vec<&str> = needle_norm.split('\n').collect();
    let n = needle_lines.len();
    if n == 0 || n > hay_lines.len() {
        return Vec::new();
    }

    // 行首字节偏移（基于归一化后的字符串）
    let mut offsets = Vec::with_capacity(hay_lines.len() + 1);
    let mut acc = 0usize;
    for line in &hay_lines {
        offsets.push(acc);
        acc += line.len() + 1;
    }

    let mut hits = Vec::new();
    for i in 0..=(hay_lines.len() - n) {
        let mut matched = true;
        for j in 0..n {
            if hay_lines[i + j].trim_end() != needle_lines[j].trim_end() {
                matched = false;
                break;
            }
        }
        if matched {
            let s = offsets[i];
            let last = i + n - 1;
            let e = (offsets[last] + hay_lines[last].len()).min(hay_norm.len());
            hits.push((s, e));
        }
    }

    // 归一化区间要映射回原串：CRLF 情况下原串更长，按前缀比例不可靠，
    // 因此这里用一个保守策略：把归一化区间两侧文本在原串里重新定位。
    if hits.is_empty() || hay_norm.len() == hay.len() {
        return hits;
    }
    hits.into_iter()
        .filter_map(|(s, e)| relocate(hay, &hay_norm, s, e))
        .collect()
}

fn relocate(original: &str, normalized: &str, s: usize, e: usize) -> Option<(usize, usize)> {
    // 归一化串第 s 字节对应原文第几字节：逐字符推进
    fn map_index(original: &str, normalized: &str, target: usize) -> Option<usize> {
        let mut ni = 0usize;
        let mut oi = 0usize;
        let ob = original.as_bytes();
        let nb = normalized.as_bytes();
        while ni < target {
            if ni >= nb.len() || oi >= ob.len() {
                return None;
            }
            if nb[ni] == b'\n' && ob[oi] == b'\r' {
                oi += 1;
                continue;
            }
            ni += 1;
            oi += 1;
        }
        Some(oi)
    }
    let start = map_index(original, normalized, s)?;
    let end = map_index(original, normalized, e)?;
    Some((start, end))
}

fn apply_edits(
    content: &str,
    edits: &[(String, String, bool)],
) -> anyhow::Result<(String, i64, i64, usize)> {
    let mut current = content.to_string();
    let (mut added, mut removed) = (0i64, 0i64);
    let mut applied = 0usize;

    for (old, new, replace_all) in edits {
        let ranges = find_ranges(&current, old);
        if ranges.is_empty() {
            bail!(
                "找不到要替换的原文（前 120 字符）：{}\n提示：先 read_file 确认当前内容，再按原文精确匹配",
                &old.chars().take(120).collect::<String>()
            );
        }
        if ranges.len() > 1 && !*replace_all {
            bail!(
                "这段原文在文件里出现了 {} 次，无法确定改哪一处；把 oldString 写得更长一些，或设 replaceAll=true",
                ranges.len()
            );
        }
        let targets = if *replace_all { ranges } else { vec![ranges[0]] };

        for (s, e) in targets.into_iter().rev() {
            current.replace_range(s..e, new);
            applied += 1;
        }
        let (_, a, r) = unified_diff("", &content.replace(old, new), &current);
        added += a;
        removed += r;
    }
    Ok((current, added, removed, applied))
}

pub async fn edit_file(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let raw = arg_str(input, "path").ok_or_else(|| anyhow!("缺少 path 参数"))?;
    let old = arg_str(input, "oldString").ok_or_else(|| anyhow!("缺少 oldString 参数"))?;
    let new = arg_str(input, "newString").ok_or_else(|| anyhow!("缺少 newString 参数"))?;
    let replace_all = arg_bool(input, "replaceAll").unwrap_or(false);
    if old == new {
        bail!("oldString 与 newString 相同，没有需要修改的内容");
    }

    let abs = resolve(&ctx.workspace, &raw)?;
    let rel_path = rel(&ctx.workspace, &abs);
    let before = read_text(&abs)?;

    let (after, _, _, applied) = apply_edits(&before, &[(old, new, replace_all)])?;
    fs::write(&abs, after.as_bytes())?;

    let (diff, added, removed) = unified_diff(&rel_path, &before, &after);
    let mut outcome = ok(format!(
        "已修改 {rel_path}（{applied} 处，+{added} / -{removed}）\n\n{diff}"
    ));
    outcome.changes.push(change(rel_path, "edit", added, removed));
    Ok(outcome)
}

pub async fn multi_edit(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let default_path = arg_str(input, "path");
    let edits = input
        .get("edits")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("缺少 edits 数组"))?;
    if edits.is_empty() {
        bail!("edits 是空的");
    }

    // 先按文件分组，全部在内存里改完再落盘（任一失败就整体放弃）
    let mut order: Vec<String> = Vec::new();
    let mut plan: std::collections::HashMap<String, Vec<(String, String, bool)>> =
        std::collections::HashMap::new();

    for (i, edit) in edits.iter().enumerate() {
        let path = arg_str(edit, "path")
            .or_else(|| default_path.clone())
            .ok_or_else(|| anyhow!("第 {} 条编辑没有 path，也没有默认 path", i + 1))?;
        let old = arg_str(edit, "oldString").ok_or_else(|| anyhow!("第 {} 条缺 oldString", i + 1))?;
        let new = arg_str(edit, "newString").ok_or_else(|| anyhow!("第 {} 条缺 newString", i + 1))?;
        let all = arg_bool(edit, "replaceAll").unwrap_or(false);
        if !plan.contains_key(&path) {
            order.push(path.clone());
        }
        plan.entry(path).or_default().push((old, new, all));
    }

    let mut results: Vec<String> = Vec::new();
    let mut changes = Vec::new();
    let mut writes: Vec<(PathBuf, String, String)> = Vec::new(); // (abs, rel, 新内容)

    for path in order {
        let abs = resolve(&ctx.workspace, &path)?;
        let rel_path = rel(&ctx.workspace, &abs);
        let before = read_text(&abs)?;
        let batch = plan.remove(&path).unwrap_or_default();
        let (after, added, removed, applied) = apply_edits(&before, &batch)
            .map_err(|e| anyhow!("{rel_path}：{e}"))?;
        let (diff, _, _) = unified_diff(&rel_path, &before, &after);
        results.push(format!(
            "{rel_path}（{applied} 处，+{added} / -{removed}）\n{diff}"
        ));
        changes.push(change(rel_path.clone(), "edit", added, removed));
        writes.push((abs, rel_path, after));
    }

    for (abs, _, after) in writes {
        fs::write(&abs, after.as_bytes())?;
    }

    let mut outcome = ok(format!("已修改 {} 个文件：\n\n{}", results.len(), results.join("\n\n")));
    outcome.changes = changes;
    Ok(outcome)
}

// ---------------------------------------------------------------- 审批预览

/// 给审批卡片生成 diff。命令类工具没有预览。
pub fn preview_diff(workspace: &str, tool: &str, input: &Value) -> Option<String> {
    let root = Path::new(workspace);
    match tool {
        "write_file" => {
            let raw = arg_str(input, "path")?;
            let content = arg_str(input, "content")?;
            let abs = resolve(root, &raw).ok()?;
            let before = fs::read_to_string(&abs).unwrap_or_default();
            let rel_path = rel(root, &abs);
            let (diff, added, removed) = unified_diff(&rel_path, &before, &content);
            Some(format!(
                "{}\n\n(+{added} / -{removed})",
                cap(&diff, 6000)
            ))
        }
        "edit_file" => {
            let raw = arg_str(input, "path")?;
            let old = arg_str(input, "oldString")?;
            let new = arg_str(input, "newString")?;
            let all = arg_bool(input, "replaceAll").unwrap_or(false);
            let abs = resolve(root, &raw).ok()?;
            let before = fs::read_to_string(&abs).ok()?;
            let after = apply_edits(&before, &[(old, new, all)]).ok()?.0;
            let rel_path = rel(root, &abs);
            let (diff, added, removed) = unified_diff(&rel_path, &before, &after);
            Some(format!(
                "{}\n\n(+{added} / -{removed})",
                cap(&diff, 6000)
            ))
        }
        "multi_edit" => {
            let default_path = arg_str(input, "path");
            let edits = input.get("edits")?.as_array()?;
            let mut files: Vec<String> = Vec::new();
            let mut seen: Vec<String> = Vec::new();
            for edit in edits {
                let path = arg_str(edit, "path").or_else(|| default_path.clone())?;
                if seen.contains(&path) {
                    continue;
                }
                seen.push(path.clone());
                let abs = resolve(root, &path).ok()?;
                let before = fs::read_to_string(&abs).ok()?;
                let mut after = before.clone();
                for e in edits {
                    let target = arg_str(e, "path").or_else(|| default_path.clone());
                    if target.as_deref() != Some(path.as_str()) {
                        continue;
                    }
                    let (old, new) = (arg_str(e, "oldString")?, arg_str(e, "newString")?);
                    let all = arg_bool(e, "replaceAll").unwrap_or(false);
                    after = apply_edits(&after, &[(old, new, all)]).ok()?.0;
                }
                let (diff, added, removed) = unified_diff(&path, &before, &after);
                files.push(format!("{diff}\n(+{added} / -{removed})"));
            }
            Some(cap(&files.join("\n\n"), 8000))
        }
        _ => None,
    }
}

fn cap(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    format!("{head}\n...[diff 过长已截断]")
}

// ---------------------------------------------------------------- glob

pub async fn glob(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let pattern = arg_str(input, "pattern").ok_or_else(|| anyhow!("缺少 pattern 参数"))?;
    let base_raw = arg_str(input, "path").unwrap_or_default();
    let base = resolve(&ctx.workspace, &base_raw)?;
    let max = arg_i64(input, "maxResults").unwrap_or(100).clamp(1, 500) as usize;

    let matcher = GlobBuilder::new(&pattern.replace('\\', "/"))
        .literal_separator(false)
        .build()
        .map_err(|e| anyhow!("glob 语法有问题：{e}"))?
        .compile_matcher();

    let mut hits: Vec<String> = Vec::new();
    let mut truncated = false;
    for entry in walk(&base) {
        if !entry.file_type().is_file() {
            continue;
        }
        let rel_path = rel(&ctx.workspace, entry.path());
        if matcher.is_match(&rel_path) || matcher.is_match(entry.file_name().to_string_lossy().as_ref()) {
            hits.push(rel_path);
            if hits.len() >= max {
                truncated = true;
                break;
            }
        }
    }
    hits.sort();
    let mut out = if hits.is_empty() {
        format!("没有匹配 {pattern} 的文件")
    } else {
        hits.join("\n")
    };
    if truncated {
        out.push_str(&format!("\n\n[已达 {max} 条上限，收窄 pattern 或提高 maxResults]"));
    }
    Ok(ok(out))
}

// ---------------------------------------------------------------- grep

pub async fn grep(input: &Value, ctx: &Ctx<'_>) -> anyhow::Result<ToolOutcome> {
    let pattern = arg_str(input, "pattern").ok_or_else(|| anyhow!("缺少 pattern 参数"))?;
    let base_raw = arg_str(input, "path").unwrap_or_default();
    let base = resolve(&ctx.workspace, &base_raw)?;
    let fixed = arg_bool(input, "fixed").unwrap_or(false);
    let case_sensitive = arg_bool(input, "caseSensitive").unwrap_or(true);
    let context = arg_i64(input, "contextLines").unwrap_or(0).clamp(0, 10) as usize;
    let max = arg_i64(input, "maxResults").unwrap_or(100).clamp(1, 500) as usize;

    let source = if fixed {
        regex::escape(&pattern)
    } else {
        pattern.clone()
    };
    let re = RegexBuilder::new(&source)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| anyhow!("正则编译失败：{e}"))?;

    let mut out: Vec<String> = Vec::new();
    let mut hits = 0usize;
    let mut truncated = false;

    'outer: for entry in walk(&base) {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() as usize > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(path) else { continue };
        if bytes.iter().take(8192).any(|b| *b == 0) {
            continue; // 二进制
        }
        let Ok(text) = String::from_utf8(bytes) else { continue };
        let lines: Vec<&str> = text.lines().collect();
        let rel_path = rel(&ctx.workspace, path);

        for (i, line) in lines.iter().enumerate() {
            if !re.is_match(line) {
                continue;
            }
            if context > 0 {
                let from = i.saturating_sub(context);
                let to = (i + context + 1).min(lines.len());
                for (j, ctx_line) in lines.iter().enumerate().take(to).skip(from) {
                    out.push(format!("{rel_path}:{}: {ctx_line}", j + 1));
                }
                out.push("--".into());
            } else {
                out.push(format!("{rel_path}:{}: {line}", i + 1));
            }
            hits += 1;
            if hits >= max {
                truncated = true;
                break 'outer;
            }
        }
    }

    let mut text = if out.is_empty() {
        format!("没有命中：{pattern}")
    } else {
        out.join("\n")
    };
    if truncated {
        text.push_str(&format!("\n\n[已达 {max} 条命中上限]"));
    }
    Ok(ok(text))
}