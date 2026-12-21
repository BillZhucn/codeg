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
//! - quoted mentions inside Markdown fenced code blocks (including fences
//!   nested inside blockquotes and list items), indented code blocks, and
//!   inline code spans,
//! - unclosed bare prose mentions (only truncated structured citation blocks
//!   starting with `<citation_entries>` or `<rollout_ids>` consume to EOF),
//! - and all surrounding bytes (except absorbing one line-ending seam when a
//!   block occupied its own line, and trailing whitespace when nothing follows).

use std::borrow::Cow;
use std::collections::HashSet;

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

#[derive(Clone, Copy)]
enum Container {
    Blockquote,
    ListItem(usize),
}

#[derive(Clone, Copy)]
struct LineCursor<'a> {
    line: &'a str,
    idx: usize,
    col: usize,
    tab_rem: usize,
}

impl<'a> LineCursor<'a> {
    fn new(line: &'a str) -> Self {
        Self {
            line,
            idx: 0,
            col: 0,
            tab_rem: 0,
        }
    }

    fn peek_byte(&self) -> Option<u8> {
        if self.tab_rem > 0 {
            Some(b' ')
        } else {
            self.line.as_bytes().get(self.idx).copied()
        }
    }

    fn peek_is_space(&self) -> bool {
        matches!(self.peek_byte(), Some(b' ' | b'\t'))
    }

    fn is_blank(&self) -> bool {
        self.line.as_bytes()[self.idx..]
            .iter()
            .all(|&b| b == b' ' || b == b'\t')
    }

    fn consume_spaces(&mut self, max: usize) -> usize {
        let bytes = self.line.as_bytes();
        let mut consumed = 0;
        while consumed < max {
            if self.tab_rem > 0 {
                let take = self.tab_rem.min(max - consumed);
                self.tab_rem -= take;
                self.col += take;
                consumed += take;
            } else if let Some(&b) = bytes.get(self.idx) {
                match b {
                    b' ' => {
                        self.idx += 1;
                        self.col += 1;
                        consumed += 1;
                    }
                    b'\t' => {
                        let width = 4 - (self.col % 4);
                        let take = width.min(max - consumed);
                        self.idx += 1;
                        self.col += take;
                        self.tab_rem = width - take;
                        consumed += take;
                    }
                    _ => break,
                }
            } else {
                break;
            }
        }
        consumed
    }

    fn consume_blockquote(&mut self) -> bool {
        let saved = *self;
        self.consume_spaces(3);
        if self.peek_byte() != Some(b'>') {
            *self = saved;
            return false;
        }
        self.idx += 1;
        self.col += 1;
        self.consume_spaces(1);
        true
    }

    fn consume_list_indent(&mut self, needed: usize) -> bool {
        if self.is_blank() {
            return true;
        }
        let saved = *self;
        if self.consume_spaces(needed) == needed {
            true
        } else {
            *self = saved;
            false
        }
    }

    fn parse_list_marker(&mut self, in_paragraph: bool) -> Option<usize> {
        let saved = *self;
        let indent = self.consume_spaces(3);
        if self.peek_is_space() {
            *self = saved;
            return None;
        }
        let bytes = self.line.as_bytes();
        let marker_width = match self.peek_byte()? {
            b'-' | b'*' | b'+' => {
                self.idx += 1;
                self.col += 1;
                1
            }
            b if b.is_ascii_digit() => {
                let start = self.idx;
                let mut pos = start;
                while bytes.get(pos).is_some_and(u8::is_ascii_digit) {
                    pos += 1;
                }
                let digits = pos - start;
                let delim = bytes.get(pos).copied();
                if digits > 9 || !matches!(delim, Some(b'.' | b')')) {
                    *self = saved;
                    return None;
                }
                if in_paragraph {
                    let num = &bytes[start..pos];
                    let trimmed = num
                        .iter()
                        .position(|&d| d != b'0')
                        .map_or(&[][..], |nz| &num[nz..]);
                    if trimmed != b"1" {
                        *self = saved;
                        return None;
                    }
                }
                let width = digits + 1;
                self.idx += width;
                self.col += width;
                width
            }
            _ => {
                *self = saved;
                return None;
            }
        };

        let after_marker = *self;
        if self.is_blank() {
            if in_paragraph {
                *self = saved;
                return None;
            }
            return Some(indent + marker_width + 1);
        }
        let after_spaces = self.consume_spaces(usize::MAX);
        if after_spaces == 0 {
            *self = saved;
            return None;
        }
        if after_spaces <= 4 {
            Some(indent + marker_width + after_spaces)
        } else {
            *self = after_marker;
            self.consume_spaces(1);
            Some(indent + marker_width + 1)
        }
    }

    fn has_four_space_indent(&self) -> bool {
        let mut probe = *self;
        probe.consume_spaces(4) == 4
    }

    fn is_atx_heading(&self) -> bool {
        let mut probe = *self;
        probe.consume_spaces(3);
        let bytes = probe.line.as_bytes();
        let start = probe.idx;
        let mut pos = start;
        while bytes.get(pos) == Some(&b'#') {
            pos += 1;
        }
        let hashes = pos - start;
        (1..=6).contains(&hashes) && matches!(bytes.get(pos), None | Some(b' ' | b'\t'))
    }

    fn is_thematic_break(&self) -> bool {
        let mut probe = *self;
        probe.consume_spaces(3);
        if probe.peek_is_space() {
            return false;
        }
        let Some(marker) = probe.peek_byte().filter(|b| matches!(b, b'-' | b'_' | b'*')) else {
            return false;
        };
        let mut count = 0;
        for &b in &probe.line.as_bytes()[probe.idx..] {
            if b == marker {
                count += 1;
            } else if b != b' ' && b != b'\t' {
                return false;
            }
        }
        count >= 3
    }

    fn is_setext_underline(&self) -> bool {
        let mut probe = *self;
        probe.consume_spaces(3);
        if probe.peek_is_space() {
            return false;
        }
        let Some(marker) = probe.peek_byte().filter(|b| matches!(b, b'=' | b'-')) else {
            return false;
        };
        let bytes = probe.line.as_bytes();
        let mut i = probe.idx;
        while bytes.get(i) == Some(&marker) {
            i += 1;
        }
        bytes[i..].iter().all(|&b| b == b' ' || b == b'\t')
    }

    fn is_lazy_continuation(&self) -> bool {
        if self.is_blank()
            || self.is_thematic_break()
            || self.is_atx_heading()
            || self.is_setext_underline()
        {
            return false;
        }
        let mut probe = *self;
        if probe.consume_blockquote() {
            return false;
        }
        probe = *self;
        if probe.parse_list_marker(true).is_some() {
            return false;
        }
        probe = *self;
        probe
            .parse_fence_marker()
            .is_none_or(|(ch, _, rest)| ch == b'`' && rest.as_bytes().contains(&b'`'))
    }

    fn parse_fence_marker(&mut self) -> Option<(u8, usize, &'a str)> {
        let saved = *self;
        self.consume_spaces(3);
        if self.peek_is_space() {
            *self = saved;
            return None;
        }
        let ch = self.peek_byte()?;
        if ch != b'`' && ch != b'~' {
            *self = saved;
            return None;
        }
        let bytes = self.line.as_bytes();
        let run_start = self.idx;
        while bytes.get(self.idx) == Some(&ch) {
            self.idx += 1;
            self.col += 1;
        }
        let run_len = self.idx - run_start;
        if run_len < 3 {
            *self = saved;
            return None;
        }
        Some((ch, run_len, &self.line[self.idx..]))
    }
}

/// Byte spans of Markdown fenced code blocks (including fences nested inside
/// blockquotes and list items), indented code blocks, and inline backtick code
/// spans matched across lines within the same Markdown block. All delimiters
/// are ASCII, so every boundary is UTF-8 valid.
fn markdown_code_spans(text: &str) -> Vec<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut inline_block: Vec<(usize, usize)> = Vec::new();
    let mut containers: Vec<Container> = Vec::new();
    let mut fence: Option<(u8, usize, usize, usize)> = None;
    let mut in_paragraph = false;
    let mut line_start = 0;
    let mut prev_line_end = 0;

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
        let mut cursor = LineCursor::new(&text[line_start..content_end]);

        let mut matched = 0;
        while matched < containers.len() {
            let ok = match containers[matched] {
                Container::Blockquote => cursor.consume_blockquote(),
                Container::ListItem(needed) => cursor.consume_list_indent(needed),
            };
            if !ok {
                break;
            }
            matched += 1;
        }

        let mut handled_lazy = false;
        if let Some((_, _, fence_start, _)) = fence.filter(|&(_, _, _, depth)| matched < depth) {
            spans.push((fence_start, prev_line_end));
            fence = None;
        }
        if fence.is_none() && matched < containers.len() {
            if in_paragraph && cursor.is_lazy_continuation() {
                inline_block.push((line_start + cursor.idx, content_end));
                handled_lazy = true;
            } else {
                flush_inline_block(bytes, &mut inline_block, &mut spans);
                containers.truncate(matched);
                in_paragraph = false;
            }
        }

        if handled_lazy {
            // Continues the active paragraph without closing its containers.
        } else if let Some((fence_char, fence_len, fence_start, _)) = fence {
            if cursor.parse_fence_marker().is_some_and(|(ch, run_len, rest)| {
                ch == fence_char && run_len >= fence_len && rest.trim().is_empty()
            }) {
                spans.push((fence_start, line_end));
                fence = None;
                in_paragraph = false;
            }
        } else if cursor.is_blank() {
            flush_inline_block(bytes, &mut inline_block, &mut spans);
            in_paragraph = false;
        } else {
            loop {
                if !in_paragraph && cursor.has_four_space_indent() {
                    break;
                }
                if cursor.is_thematic_break() || (in_paragraph && cursor.is_setext_underline()) {
                    break;
                }
                if cursor.consume_blockquote() {
                    flush_inline_block(bytes, &mut inline_block, &mut spans);
                    containers.push(Container::Blockquote);
                    in_paragraph = false;
                } else if let Some(needed) = cursor.parse_list_marker(in_paragraph) {
                    flush_inline_block(bytes, &mut inline_block, &mut spans);
                    containers.push(Container::ListItem(needed));
                    in_paragraph = false;
                } else {
                    break;
                }
            }
            let before_fence = cursor;
            if cursor.is_blank() {
                flush_inline_block(bytes, &mut inline_block, &mut spans);
                in_paragraph = false;
            } else if !in_paragraph && cursor.has_four_space_indent() {
                flush_inline_block(bytes, &mut inline_block, &mut spans);
                spans.push((line_start, line_end));
                in_paragraph = false;
            } else if let Some((ch, run_len, _)) = cursor
                .parse_fence_marker()
                .filter(|&(ch, _, rest)| ch == b'~' || !rest.as_bytes().contains(&b'`'))
            {
                flush_inline_block(bytes, &mut inline_block, &mut spans);
                fence = Some((ch, run_len, line_start, containers.len()));
                in_paragraph = false;
            } else {
                cursor = before_fence;
                let slice = (line_start + cursor.idx, content_end);
                if cursor.is_atx_heading() {
                    flush_inline_block(bytes, &mut inline_block, &mut spans);
                    inline_block.push(slice);
                    flush_inline_block(bytes, &mut inline_block, &mut spans);
                    in_paragraph = false;
                } else if cursor.is_thematic_break()
                    || (in_paragraph && cursor.is_setext_underline())
                {
                    flush_inline_block(bytes, &mut inline_block, &mut spans);
                    in_paragraph = false;
                } else {
                    inline_block.push(slice);
                    in_paragraph = true;
                }
            }
        }

        if line_end == bytes.len() {
            break;
        }
        prev_line_end = line_end;
        line_start = line_end + 1;
    }

    flush_inline_block(bytes, &mut inline_block, &mut spans);
    if let Some((_, _, fence_start, _)) = fence {
        spans.push((fence_start, bytes.len()));
    }
    spans
}

fn is_escaped_by_backslash(bytes: &[u8], mut index: usize) -> bool {
    let mut backslashes = 0usize;
    while index > 0 && bytes[index - 1] == b'\\' {
        backslashes += 1;
        index -= 1;
    }
    backslashes % 2 == 1
}

fn flush_inline_block(
    bytes: &[u8],
    slices: &mut Vec<(usize, usize)>,
    spans: &mut Vec<(usize, usize)>,
) {
    if slices.is_empty() {
        return;
    }
    let mut runs: Vec<(usize, usize)> = Vec::new();
    for &(start, end) in slices.iter() {
        let mut i = start;
        while i < end {
            if bytes[i] != b'`' {
                i += 1;
                continue;
            }
            let run_end = backtick_run_end(bytes, i, end);
            runs.push((i, run_end));
            i = run_end;
        }
    }

    let mut unmatched_widths: HashSet<usize> = HashSet::new();
    let mut r = 0;
    while r < runs.len() {
        let (open_start, open_end) = runs[r];
        if is_escaped_by_backslash(bytes, open_start) {
            if open_end - open_start > 1 {
                runs[r] = (open_start + 1, open_end);
                continue;
            }
            r += 1;
            continue;
        }
        let width = open_end - open_start;
        if unmatched_widths.contains(&width) {
            r += 1;
            continue;
        }
        let mut close = None;
        let mut scan = r + 1;
        while scan < runs.len() {
            if runs[scan].1 - runs[scan].0 == width {
                close = Some(scan);
                break;
            }
            scan += 1;
        }
        match close {
            Some(c) => {
                spans.push((open_start, runs[c].1));
                r = c + 1;
            }
            None => {
                unmatched_widths.insert(width);
                r += 1;
            }
        }
    }
    slices.clear();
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
    fn preserves_citations_in_nested_blockquote_and_list_fences() {
        let quoted_body = SAMPLE_BLOCK
            .lines()
            .map(|line| format!("> {line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let bq_tilde = format!("> ~~~xml\n{quoted_body}\n> ~~~");
        assert!(matches!(strip_memory_citations(&bq_tilde), Cow::Borrowed(_)));

        let bq_backtick_with_tail = format!("{bq_tilde}\n\n{SAMPLE_BLOCK}");
        assert_eq!(strip_memory_citations(&bq_backtick_with_tail), bq_tilde);

        let bq_unclosed_exits_at_blank =
            format!("> ~~~xml\n> <oai-mem-citation>quoted</oai-mem-citation>\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&bq_unclosed_exits_at_blank),
            "> ~~~xml\n> <oai-mem-citation>quoted</oai-mem-citation>"
        );

        let list_body = SAMPLE_BLOCK
            .lines()
            .map(|line| format!("    {line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let ordered_list = format!("10. Example:\n\n    ```xml\n{list_body}\n    ```");
        assert!(matches!(strip_memory_citations(&ordered_list), Cow::Borrowed(_)));

        let nested_bq_list = format!(
            "> - Example:\n>   ~~~xml\n{}\n>   ~~~\n\n{SAMPLE_BLOCK}",
            SAMPLE_BLOCK
                .lines()
                .map(|line| format!(">   {line}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        let expected_nested = format!(
            "> - Example:\n>   ~~~xml\n{}\n>   ~~~",
            SAMPLE_BLOCK
                .lines()
                .map(|line| format!(">   {line}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert_eq!(strip_memory_citations(&nested_bq_list), expected_nested);
    }

    #[test]
    fn preserves_citations_in_indented_code_blocks() {
        let indented = format!(
            "Example:\n\n{}",
            SAMPLE_BLOCK
                .lines()
                .map(|line| format!("    {line}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert!(matches!(strip_memory_citations(&indented), Cow::Borrowed(_)));
        assert_eq!(
            strip_memory_citations(&format!("{indented}\n\n{SAMPLE_BLOCK}")),
            indented
        );

        let bq_indented = "Example:\n\n>     <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(strip_memory_citations(bq_indented), Cow::Borrowed(_)));

        let list_indented =
            "- Example:\n\n      <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(strip_memory_citations(list_indented), Cow::Borrowed(_)));

        let after_heading =
            "# Example\n    <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(strip_memory_citations(after_heading), Cow::Borrowed(_)));

        let list_marker_indented = "-     <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(
            strip_memory_citations(list_marker_indented),
            Cow::Borrowed(_)
        ));
        assert_eq!(
            strip_memory_citations("Example:\n\n    > <oai-mem-citation>quoted</oai-mem-citation>"),
            "Example:\n\n    > <oai-mem-citation>quoted</oai-mem-citation>"
        );
        assert_eq!(
            strip_memory_citations("Paragraph\n    <oai-mem-citation>real</oai-mem-citation>"),
            "Paragraph"
        );
    }

    #[test]
    fn preserves_citations_in_multiline_inline_code_spans() {
        let multiline = "Use `<oai-mem-citation>\n</oai-mem-citation>` literally.";
        assert!(matches!(strip_memory_citations(multiline), Cow::Borrowed(_)));
        assert_eq!(
            strip_memory_citations(&format!("{multiline}\n\n{SAMPLE_BLOCK}")),
            multiline
        );

        let bq_multiline = "> Use `<oai-mem-citation>\n> </oai-mem-citation>` literally.";
        assert!(matches!(
            strip_memory_citations(bq_multiline),
            Cow::Borrowed(_)
        ));

        let stray_then_real = format!("Unclosed `foo.\n\n{SAMPLE_BLOCK}");
        assert_eq!(strip_memory_citations(&stray_then_real), "Unclosed `foo.");

        let escaped = "\\`<oai-mem-citation>x</oai-mem-citation>\\`";
        assert_eq!(strip_memory_citations(escaped), "\\`\\`");

        let double_backslash = "\\\\`<oai-mem-citation>x</oai-mem-citation>`";
        assert!(matches!(
            strip_memory_citations(double_backslash),
            Cow::Borrowed(_)
        ));

        let heading_inline = "Unclosed `foo\n# Heading `<oai-mem-citation>x</oai-mem-citation>`";
        assert!(matches!(
            strip_memory_citations(heading_inline),
            Cow::Borrowed(_)
        ));

        let lazy_list = "- Use `<oai-mem-citation>\n</oai-mem-citation>` literally.";
        assert!(matches!(strip_memory_citations(lazy_list), Cow::Borrowed(_)));

        let lazy_bq = "> Use `<oai-mem-citation>\n</oai-mem-citation>` literally.";
        assert!(matches!(strip_memory_citations(lazy_bq), Cow::Borrowed(_)));

        let ordered_two = "Use `<oai-mem-citation>\n2. </oai-mem-citation>` literally.";
        assert!(matches!(strip_memory_citations(ordered_two), Cow::Borrowed(_)));

        let thematic_then_code = "- item\n- - -\n    <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(
            strip_memory_citations(thematic_then_code),
            Cow::Borrowed(_)
        ));

        let setext_then_code = "Title\n===\n    <oai-mem-citation>quoted</oai-mem-citation>";
        assert!(matches!(
            strip_memory_citations(setext_then_code),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn treats_single_line_triple_backticks_as_inline_code() {
        let input = format!("Tag: ```<oai-mem-citation>``` is internal.\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&input),
            "Tag: ```<oai-mem-citation>``` is internal."
        );

        let line_start =
            format!("```<oai-mem-citation>x</oai-mem-citation>```\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&line_start),
            "```<oai-mem-citation>x</oai-mem-citation>```"
        );

        let quoted_line_start =
            format!("> ```<oai-mem-citation>x</oai-mem-citation>```\n\n{SAMPLE_BLOCK}");
        assert_eq!(
            strip_memory_citations(&quoted_line_start),
            "> ```<oai-mem-citation>x</oai-mem-citation>```"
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
