//! Incremental `text/event-stream` framing: bytes in, complete `data:` payloads out.

#[derive(Default)]
pub struct Frames {
    pending: Vec<u8>,
}

impl Frames {
    /// Adds `chunk` and returns every frame it completed, as its joined `data:` lines.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(end) = boundary(&self.pending) {
            let frame: Vec<u8> = self.pending.drain(..end).collect();
            if let Ok(text) = std::str::from_utf8(&frame) {
                let data: Vec<&str> = text
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
                    .collect();
                if !data.is_empty() {
                    out.push(data.join("\n"));
                }
            }
        }
        out
    }
}

fn boundary(buf: &[u8]) -> Option<usize> {
    let lf = buf.windows(2).position(|pair| pair == b"\n\n").map(|at| at + 2);
    let crlf = buf.windows(4).position(|quad| quad == b"\r\n\r\n").map(|at| at + 4);
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (one, other) => one.or(other),
    }
}

#[cfg(test)]
mod tests {
    use super::Frames;

    #[test]
    fn frames_survive_split_chunks() {
        let mut frames = Frames::default();
        assert_eq!(frames.push(b"data: {\"a\""), Vec::<String>::new());
        assert_eq!(frames.push(b":1}\n\n: ping\n\ndata: x\r\n\r\n"), vec!["{\"a\":1}".to_owned(), "x".to_owned()]);
    }
}
