//! Route JSON `ui` fences to the Inline UI renderer in `OpenCode` Web. Rune also
//! registers `ui` for its outline format, and its built-in renderer can win
//! after the page initializes. `opman-ui` uses the regular Markdown hook.

use serde_json::Value;

struct Fence<'a> {
    marker: u8,
    width: usize,
    info: &'a str,
}

impl<'a> Fence<'a> {
    fn at_start(line: &'a str) -> Option<Self> {
        let trimmed = line.trim_start_matches(' ');
        if line.len() - trimmed.len() > 3 {
            return None;
        }
        let marker = *trimmed.as_bytes().first()?;
        if !matches!(marker, b'`' | b'~') {
            return None;
        }
        let width = trimmed.bytes().take_while(|&byte| byte == marker).count();
        let info = trimmed.get(width..)?.trim();
        (width >= 3).then_some(Self {
            marker,
            width,
            info,
        })
    }
}

struct OpenFence<'a> {
    fence: Fence<'a>,
    info_start: usize,
    body_start: usize,
}

pub(super) struct FencedBlock<'a> {
    pub info: &'a str,
    pub info_start: usize,
    pub body: &'a str,
    pub body_start: usize,
}

pub(super) fn visit_fences(text: &str, mut visit: impl FnMut(FencedBlock<'_>)) {
    let mut open: Option<OpenFence<'_>> = None;
    let mut offset = 0;
    let mut emit = |open: OpenFence<'_>, end| {
        if let Some(body) = text.get(open.body_start..end) {
            visit(FencedBlock {
                info: open.fence.info,
                info_start: open.info_start,
                body,
                body_start: open.body_start,
            });
        }
    };
    for line in text.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        let Some(fence) = Fence::at_start(line) else {
            continue;
        };
        if let Some(current) = &open {
            if fence.marker == current.fence.marker
                && fence.width >= current.fence.width
                && fence.info.is_empty()
            {
                let closed = open.take();
                if let Some(closed) = closed {
                    emit(closed, start);
                }
            }
        } else if fence.marker != b'`' || !fence.info.contains('`') {
            let info_start = start + line.find(fence.info).unwrap_or_default();
            open = Some(OpenFence {
                fence,
                info_start,
                body_start: offset,
            });
        }
    }
    if let Some(unclosed) = open {
        emit(unclosed, text.len());
    }
}

fn widget_block(value: &Value) -> bool {
    value
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| !kind.trim().is_empty())
}

fn widget_payload(source: &str) -> bool {
    let source = source.trim();
    if !source.starts_with(['{', '[']) {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(source) else {
        return false;
    };
    if let Some(blocks) = value.as_array().or_else(|| {
        if value.get("type").is_some_and(Value::is_string) {
            return None;
        }
        value.get("blocks").and_then(Value::as_array)
    }) {
        return blocks.iter().any(widget_block);
    }
    widget_block(&value)
}

fn rewrite(text: &str) -> Option<String> {
    let mut rewritten = None;
    let mut copied = 0;
    visit_fences(text, |fence| {
        if fence.info == "ui"
            && widget_payload(fence.body)
            && let Some(before) = text.get(copied..fence.info_start)
        {
            let out = rewritten.get_or_insert_with(|| String::with_capacity(text.len()));
            out.push_str(before);
            out.push_str("opman-ui");
            copied = fence.info_start + fence.info.len();
        }
    });
    let mut out = rewritten?;
    out.push_str(text.get(copied..)?);
    Some(out)
}

pub fn rewrite_text(value: &mut Value) -> bool {
    let Some(text) = value.as_str().and_then(rewrite) else {
        return false;
    };
    *value = Value::String(text);
    true
}

#[cfg(test)]
mod tests {
    use super::rewrite;

    #[test]
    fn routes_json_widgets_but_preserves_outlines_and_fence_examples() {
        let text = concat!(
            "before\n```ui\nstatus Ready\n```\n",
            "````markdown\n```ui\n{\"type\":\"card\"}\n```\n````\n",
            "```ui\n{\"type\":\"card\",\"title\":\"Example\"}\n```\n",
            "```tool-cards\n{\"type\":\"tool\"}\n```\n",
            "  ~~~ ui \r\n{\"blocks\":[{\"type\":\"table\"}]}\r\n  ~~~\r\n",
            "```ui\n[{\"type\":\"badge\"}]",
        );
        let expected = text
            .replace(
                "```ui\n{\"type\":\"card\",\"title\"",
                "```opman-ui\n{\"type\":\"card\",\"title\"",
            )
            .replace("~~~ ui", "~~~ opman-ui")
            .replace(
                "```ui\n[{\"type\":\"badge\"}]",
                "```opman-ui\n[{\"type\":\"badge\"}]",
            );
        assert_eq!(rewrite(text).as_deref(), Some(expected.as_str()));
        assert_eq!(rewrite("```ui\n{\"arbitrary\":\"JSON\"}\n```"), None);
    }
}
