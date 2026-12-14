use quick_xml::{Reader, events::Event};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Result;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Auto,
    Json,
    Ndjson,
    Csv,
    Tsv,
    Xml,
    Yaml,
    Prometheus,
    Text,
}

impl Format {
    pub fn detect(content_type: &str) -> Self {
        let mime = content_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if mime.contains("ndjson") || mime.contains("jsonl") || mime.contains("json-seq") {
            Self::Ndjson
        } else if mime.ends_with("/json") || mime.ends_with("+json") {
            Self::Json
        } else if mime.ends_with("/csv") {
            Self::Csv
        } else if mime.ends_with("/tab-separated-values") {
            Self::Tsv
        } else if mime.ends_with("xml") {
            Self::Xml
        } else if mime.ends_with("yaml") || mime.ends_with("yml") {
            Self::Yaml
        } else if mime.contains("openmetrics") {
            Self::Prometheus
        } else {
            Self::Auto
        }
    }
}

pub fn parse(format: Format, bytes: &[u8]) -> Result<(Value, &'static str)> {
    let text = std::str::from_utf8(bytes).map_err(|_| "The API response is not UTF-8.")?;
    let input = text.trim_start_matches('\u{feff}');
    match format {
        Format::Auto => {
            if let Ok(json) = serde_json::from_str(input) {
                return Ok((json, "json"));
            }
            if input.trim_start().starts_with('<')
                && let Ok(parsed) = xml(input)
            {
                return Ok((parsed, "xml"));
            }
            if input.lines().any(|line| line.starts_with("# TYPE ")) {
                return Ok((prometheus(input), "prometheus"));
            }
            Ok((Value::String(input.into()), "text"))
        }
        Format::Json => serde_json::from_str(input)
            .map(|v| (v, "json"))
            .map_err(|_| "Invalid JSON response."),
        Format::Ndjson => input
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line.trim_start_matches('\u{1e}')))
            .collect::<std::result::Result<Vec<Value>, _>>()
            .map(|rows| (Value::Array(rows), "ndjson"))
            .map_err(|_| "Invalid newline-delimited JSON response."),
        Format::Csv => delimited(input, b',').map(|v| (v, "csv")),
        Format::Tsv => delimited(input, b'\t').map(|v| (v, "tsv")),
        Format::Xml => xml(input).map(|v| (v, "xml")),
        Format::Yaml => serde_yaml_ng::from_str(input)
            .map(|v| (v, "yaml"))
            .map_err(|_| "Invalid YAML response."),
        Format::Prometheus => Ok((prometheus(input), "prometheus")),
        Format::Text => Ok((Value::String(input.into()), "text")),
    }
}

fn delimited(input: &str, delimiter: u8) -> Result<Value> {
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .from_reader(input.as_bytes());
    let headers = reader
        .headers()
        .map_err(|_| "Invalid delimited response.")?
        .iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let rows = reader
        .records()
        .map(|row| {
            let row = row.map_err(|_| "Invalid delimited response.")?;
            Ok(Value::Object(
                headers
                    .iter()
                    .zip(row.iter())
                    .map(|(key, val)| {
                        let value = match serde_json::from_str(val) {
                            Ok(value @ (Value::Number(_) | Value::Bool(_))) => value,
                            _ => Value::String(val.into()),
                        };
                        (key.to_owned(), value)
                    })
                    .collect(),
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Value::Array(rows))
}

struct Element {
    name: String,
    fields: Map<String, Value>,
    text: String,
}

fn xml(input: &str) -> Result<Value> {
    const INVALID: &str = "Invalid or unsupported XML response.";
    let mut reader = Reader::from_str(input);
    reader.config_mut().expand_empty_elements = true;
    let mut stack: Vec<Element> = Vec::new();
    let mut root = None;
    loop {
        match reader.read_event().map_err(|_| INVALID)? {
            Event::Start(start) => {
                if stack.len() >= 64 {
                    return Err("XML nesting exceeds the limit.");
                }
                let name = start.name().into_inner().to_owned();
                let mut attributes = Map::new();
                for attr in start.attributes() {
                    let attr = attr.map_err(|_| INVALID)?;
                    let key = attr.key.into_inner();
                    let value = attr
                        .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                        .map_err(|_| INVALID)?;
                    attributes.insert(key.into(), Value::String(value.into_owned()));
                }
                let fields = if attributes.is_empty() {
                    Map::new()
                } else {
                    Map::from_iter([("@attr".into(), Value::Object(attributes))])
                };
                stack.push(Element {
                    name,
                    fields,
                    text: String::new(),
                });
            }
            Event::End(_) => {
                let Element {
                    name,
                    mut fields,
                    text,
                } = stack.pop().ok_or(INVALID)?;
                let value = if fields.is_empty() {
                    Value::String(text.trim().into())
                } else {
                    if !text.trim().is_empty() {
                        fields.insert("#text".into(), Value::String(text.trim().into()));
                    }
                    Value::Object(fields)
                };
                if let Some(parent) = stack.last_mut() {
                    append_child(&mut parent.fields, name, value);
                } else if root.replace(json!({name: value})).is_some() {
                    return Err(INVALID);
                }
            }
            Event::Text(text) => {
                if let Some(element) = stack.last_mut() {
                    element.text.push_str(&text.into_inner());
                }
            }
            Event::CData(text) => {
                if let Some(element) = stack.last_mut() {
                    element.text.push_str(&text.into_inner());
                }
            }
            Event::GeneralRef(reference) => {
                if let Some(element) = stack.last_mut() {
                    let reference = reference.into_inner();
                    let escaped = format!("&{reference};");
                    element
                        .text
                        .push_str(&quick_xml::escape::unescape(&escaped).map_err(|_| INVALID)?);
                }
            }
            Event::DocType(_) => return Err("XML document type declarations are unsupported."),
            Event::Eof => break,
            _ => {}
        }
    }
    if !stack.is_empty() {
        return Err(INVALID);
    }
    root.ok_or(INVALID)
}

fn append_child(fields: &mut Map<String, Value>, name: String, value: Value) {
    match fields.entry(name) {
        serde_json::map::Entry::Vacant(entry) => {
            entry.insert(value);
        }
        serde_json::map::Entry::Occupied(mut entry) => match entry.get_mut() {
            Value::Array(items) => items.push(value),
            old => *old = Value::Array(vec![old.take(), value]),
        },
    }
}

fn prometheus(input: &str) -> Value {
    Value::Array(
        input
            .lines()
            .filter_map(|line| {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    return None;
                }
                let mut labels = Map::new();
                let (name, rest) = if let Some((name, suffix)) = line.split_once('{')
                    && !name.contains(char::is_whitespace)
                {
                    let (parsed, rest) = prometheus_labels(suffix)?;
                    labels = parsed;
                    (name, rest)
                } else {
                    line.split_once(char::is_whitespace)?
                };
                let mut fields = rest.split_whitespace();
                let raw = fields.next()?;
                let parsed = raw
                    .parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64);
                let value = parsed.map_or_else(|| Value::String(raw.into()), Value::Number);
                let mut sample = Map::from_iter([
                    ("name".into(), Value::String(name.into())),
                    ("labels".into(), Value::Object(labels)),
                    ("value".into(), value),
                ]);
                if let Some(timestamp) = fields
                    .next()
                    .and_then(|v| v.parse::<f64>().ok())
                    .and_then(serde_json::Number::from_f64)
                {
                    sample.insert("timestamp".into(), Value::Number(timestamp));
                }
                Some(Value::Object(sample))
            })
            .collect(),
    )
}

fn prometheus_labels(mut rest: &str) -> Option<(Map<String, Value>, &str)> {
    let mut labels = Map::new();
    loop {
        rest = rest.trim_start();
        if let Some(tail) = rest.strip_prefix('}') {
            return Some((labels, tail));
        }
        let (name, assignment) = rest.split_once('=')?;
        let string = assignment.trim_start().strip_prefix('"')?;
        let mut escaped = false;
        let end = string.char_indices().find_map(|(i, ch)| {
            if escaped {
                escaped = false;
                return None;
            }
            if ch == '\\' {
                escaped = true;
            }
            (ch == '"').then_some(i)
        })?;
        let quoted = assignment.trim_start().get(..end + 2)?;
        labels.insert(name.trim().into(), serde_json::from_str(quoted).ok()?);
        rest = string.get(end + 1..)?.trim_start();
        if let Some(tail) = rest.strip_prefix(',') {
            rest = tail;
        } else {
            return rest.strip_prefix('}').map(|tail| (labels, tail));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_api_formats() -> Result<()> {
        for (format, input, expected) in [
            (Format::Json, r#"{"value":1}"#, json!({"value":1})),
            (
                Format::Ndjson,
                "{\"a\":1}\n{\"a\":2}",
                json!([{"a":1},{"a":2}]),
            ),
            (
                Format::Csv,
                "label,count\n\"a,b\",2",
                json!([{"label":"a,b","count":2}]),
            ),
            (
                Format::Tsv,
                "label\tok\na\ttrue",
                json!([{"label":"a","ok":true}]),
            ),
            (
                Format::Xml,
                "<r id='1'><item>A &amp; B</item><item>C</item></r>",
                json!({"r":{"@attr":{"id":"1"},"item":["A & B","C"]}}),
            ),
            (Format::Yaml, "count: 2", json!({"count":2})),
            (
                Format::Prometheus,
                "runs{label=\"a,b\"} 2 100",
                json!([{"name":"runs","labels":{"label":"a,b"},"value":2.0,"timestamp":100.0}]),
            ),
            (Format::Text, "log line", json!("log line")),
        ] {
            assert_eq!(parse(format, input.as_bytes())?.0, expected);
        }
        assert!(parse(Format::Xml, b"<!DOCTYPE r><r/>").is_err());
        Ok(())
    }
}
