//! Codex's internal memory citation blocks (`<oai-mem-citation>…</oai-mem-citation>`),
//! stripped on display so raw metadata text never leaks into rendered replies.
//!
//! When Codex relies on persisted memories (`MEMORY.md`, rollout summaries), it
//! appends a literal XML block to the end of its assistant message for internal
//! telemetry/usage tracking. The rollout retains the block in full, and without
//! stripping it here a markdown sanitizer drops the unknown tags while leaving
//! their text concatenated into the reply.
//!
//! This helper preserves:
//! - quoted mentions inside Markdown fenced code blocks and inline code spans,
//! - unclosed bare prose mentions (only truncated structured citation blocks
//!   starting with `<citation_entries>` or `<rollout_ids>` consume to EOF),
//! - and all surrounding bytes (except absorbing one line-ending seam when a
//!   block occupied its own line, and trailing whitespace when nothing follows).

use std::borrow::Cow;

const OPEN: &str = "<oai-mem-citation>";
const CLOSE: &str = "</oai-mem-citation>";
const STRUCTURED_CHILD_OPENERS: [&str; 2] = ["<citation_entries>", "<rollout_ids>"];

/// `text` with Codex `<oai-mem-citation>` blocks outside literal Markdown code
/// removed, or `Cow::Borrowed(text)` when nothing is stripped.
pub(crate) fn strip_memory_citations(text: &str) -> Cow<'_, str> {
    if !text.contains(OPEN) {
        return Cow::Borrowed(text);
    }

    let code_spans = markdown_code_spans(text);
    let mut search_from = 0;
    let mut copied_from = 0;
    let mut out = String::new();
    let mut changed = false;

    while let Some(open) = index_of_outside_code(text, OPEN, search_from, &code_spans) {
        let body_start = open + OPEN.len();
        match index_of_outside_code(text, CLOSE, body_start, &code_spans) {
            Some(close) => {
                // Keep an earlier unclosed prose mention from swallowing text
                // up to the closing tag of a later real citation block.
                if let Some(next_open) = index_of_outside_code(text, OPEN, body_start, &code_spans)
                    .filter(|&pos| pos < close)
                {
                    search_from = next_open;
                    continue;
                }
                changed = true;
                out.push_str(&text[copied_from..open]);
                let mut after = close + CLOSE.len();
                if open == 0 || text.as_bytes()[open - 1] == b'\n' {
                    if text[after..].starts_with("\r\n") {
                        after += 2;
                    } else if text[after..].starts_with('\n') {
                        after += 1;
                    }
                }
                copied_from = after;
                search_from = after;
            }
            None => {
                if is_unclosed_structured_citation(&text[body_start..]) {
                    changed = true;
                    out.push_str(&text[copied_from..open]);
                    copied_from = text.len();
                    break;
                }
                search_from = body_start;
            }
        }
    }

    if !changed {
        return Cow::Borrowed(text);
    }

    let remainder = &text[copied_from..];
    if remainder.trim().is_empty() {
        out.truncate(out.trim_end().len());
    } else {
        out.push_str(remainder);
    }
    Cow::Owned(out)
}

fn is_unclosed_structured_citation(after_open: &str) -> bool {
    let trimmed = after_open.trim_start();
    trimmed.is_empty()
        || STRUCTURED_CHILD_OPENERS
            .iter()
            .any(|tag| trimmed.starts_with(tag) || tag.starts_with(trimmed))
}

fn is_within(index: usize, spans: &[(usize, usize)]) -> bool {
    spans.iter().any(|&(start, end)| index >= start && index < end)
}

fn index_of_outside_code(
    text: &str,
    marker: &str,
    mut from: usize,
    spans: &[(usize, usize)],
) -> Option<usize> {
    while let Some(rel) = text[from..].find(marker) {
        let pos = from + rel;
        if !is_within(pos, spans) {
            return Some(pos);
        }
        from = pos + marker.len();
    }
    None
}

/// Byte spans of Markdown fenced code blocks and single-line inline backtick
/// code spans. All delimiters are ASCII, so every boundary is UTF-8 valid.
fn markdown_code_spans(text: &str) -> Vec<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut fence: Option<(u8, usize, usize)> = None;
    let mut line_start = 0;

    loop {
        let line_end = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |offset| line_start + offset);
        let content_end = if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end - 1
        } else {
            line_end
        };
        let marker = parse_fence_marker(&text[line_start..content_end]);

        if let Some((fence_char, fence_len, fence_start)) = fence {
            if marker.is_some_and(|(ch, run_len, rest)| {
                ch == fence_char && run_len >= fence_len && rest.trim().is_empty()
            }) {
                spans.push((fence_start, line_end));
                fence = None;
            }
        } else if let Some((ch, run_len, _)) =
            marker.filter(|&(ch, _, rest)| ch == b'~' || !rest.as_bytes().contains(&b'`'))
        {
            fence = Some((ch, run_len, line_start));
        } else {
            collect_inline_code_spans(bytes, line_start, content_end, &mut spans);
        }

        if line_end == bytes.len() {
            break;
        }
        line_start = line_end + 1;
    }

    if let Some((_, _, fence_start)) = fence {
        spans.push((fence_start, bytes.len()));
    }
    spans
}

fn parse_fence_marker(line: &str) -> Option<(u8, usize, &str)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    let ch = *bytes.get(i)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let run_start = i;
    while i < bytes.len() && bytes[i] == ch {
        i += 1;
    }
    let run_len = i - run_start;
    if run_len < 3 {
        return None;
    }
    Some((ch, run_len, &line[i..]))
}

fn collect_inline_code_spans(
    bytes: &[u8],
    line_start: usize,
    line_end: usize,
    spans: &mut Vec<(usize, usize)>,
) {
    let mut index = line_start;
    while index < line_end {
        if bytes[index] != b'`' {
            index += 1;
            continue;
        }
        let open_end = backtick_run_end(bytes, index, line_end);
        let width = open_end - index;
        let mut close = None;
        let mut scan = open_end;
        while scan < line_end {
            if bytes[scan] != b'`' {
                scan += 1;
                continue;
            }
            let end = backtick_run_end(bytes, scan, line_end);
            if end - scan == width {
                close = Some(end);
                break;
            }
            scan = end;
        }
        match close {
            Some(end) => {
                spans.push((index, end));
                index = end;
            }
            None => index = open_end,
        }
    }
}

fn backtick_run_end(bytes: &[u8], mut index: usize, line_end: usize) -> usize {
    while index < line_end && bytes[index] == b'`' {
        index += 1;
    }
    index
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;

    use super::strip_memory_citations;

    const SAMPLE_BLOCK: &str = "\
<oai-mem-citation>
<citation_entries>
MEMORY.md:152-165|note=[prior Codeg fork and relay review context for version revalidation]
MEMORY.md:179-181|note=[prior web transport customizations and Tailscale context]
</citation_entries>
<rollout_ids>
01a28b99-913c-7cf3-b1a0-d843473f487e
</rollout_ids>
</oai-mem-citation>";

    #[test]
    fn borrows_plain_text_unchanged() {
        let input = "All checks passed.";
        assert!(matches!(strip_memory_citations(input), Cow::Borrowed(_)));
        assert_eq!(strip_memory_citations(input), input);
    }

    #[test]
    fn strips_trailing_structured_citation_block_and_blank_lines() {
        let input = format!("已完成检查。\n\n{SAMPLE_BLOCK}\n\n");
        assert_eq!(strip_memory_citations(&input), "已完成检查。");
    }

    #[test]
    fn strips_inline_and_mid_message_citations() {
        assert_eq!(
            strip_memory_citations("Done.<oai-mem-citation>selected</oai-mem-citation>"),
            "Done."
        );
        assert_eq!(
            strip_memory_citations("Read <oai-mem-citation>mem</oai-mem-citation>this."),
            "Read this."
        );
        assert_eq!(
            strip_memory_citations("Part A.\n<oai-mem-citation>c</oai-mem-citation>\nPart B."),
            "Part A.\nPart B."
        );
        assert_eq!(
            strip_memory_citations("Part A.\r\n<oai-mem-citation>c</oai-mem-citation>\r\nPart B."),
            "Part A.\r\nPart B."
        );
    }

    #[test]
    fn strips_multiple_citations_and_citation_only_messages() {
        assert_eq!(
            strip_memory_citations(
                "One.<oai-mem-citation>a</oai-mem-citation> Two.<oai-mem-citation>b</oai-mem-citation>"
            ),
            "One. Two."
        );
        assert_eq!(strip_memory_citations(SAMPLE_BLOCK), "");
        assert_eq!(strip_memory_citations(&format!("  \n{SAMPLE_BLOCK}\n  ")), "");
    }

    #[test]
    fn preserves_citations_quoted_in_inline_code_and_fences() {
        let inline_single = "Use `<oai-mem-citation>...</oai-mem-citation>` for tracking.";
        assert!(matches!(strip_memory_citations(inline_single), Cow::Borrowed(_)));

        let inline_double = "Use ``<oai-mem-citation>`note`</oai-mem-citation>`` literally.";
        assert!(matches!(strip_memory_citations(inline_double), Cow::Borrowed(_)));

        let fenced_backtick = format!("Example:\r\n```xml\r\n{SAMPLE_BLOCK}\r\n```\r\n");
        assert!(matches!(strip_memory_citations(&fenced_backtick), Cow::Borrowed(_)));

        let fenced_tilde = format!("Example:\n~~~xml\n{SAMPLE_BLOCK}\n~~~\n");
        assert!(matches!(strip_memory_citations(&fenced_tilde), Cow::Borrowed(_)));

        let mixed = format!("```xml\n{SAMPLE_BLOCK}\n```\n\nDone ✅\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&mixed),
            format!("```xml\n{SAMPLE_BLOCK}\n```\n\nDone ✅")
        );
    }

    #[test]
    fn treats_single_line_triple_backticks_as_inline_code() {
        let input = format!("Tag: ```<oai-mem-citation>``` is internal.\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&input),
            "Tag: ```<oai-mem-citation>``` is internal."
        );
    }

    #[test]
    fn preserves_unclosed_bare_prose_mentions_and_strips_later_real_block() {
        let prose = "The <oai-mem-citation> tag is internal.";
        assert!(matches!(strip_memory_citations(prose), Cow::Borrowed(_)));

        let with_closed_tail = format!("{prose}\n\n{SAMPLE_BLOCK}");
        assert_eq!(strip_memory_citations(&with_closed_tail), prose);

        let with_unclosed_tail =
            format!("{prose}\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2");
        assert_eq!(strip_memory_citations(&with_unclosed_tail), prose);
    }

    #[test]
    fn strips_unclosed_truncated_structured_blocks() {
        assert_eq!(
            strip_memory_citations("Done.\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2"),
            "Done."
        );
        assert_eq!(
            strip_memory_citations("Done.\n\n<oai-mem-citation>\n<cit"),
            "Done."
        );
        assert_eq!(
            strip_memory_citations("Done.\n\n<oai-mem-citation>\n<rollout_ids>\n01a2"),
            "Done."
        );
        assert_eq!(strip_memory_citations("Done.\n\n<oai-mem-citation>"), "Done.");
    }

    #[test]
    fn strips_citation_containing_backticks_in_notes() {
        let input = "修复完成。\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[fix `foo`]\n</citation_entries>\n</oai-mem-citation>";
        assert_eq!(strip_memory_citations(input), "修复完成。");
    }
}
