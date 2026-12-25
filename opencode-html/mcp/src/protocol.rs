//! JSON-RPC lines of the Model Context Protocol, as far as this server needs them.

use crate::templates::{Edit, Name};
use serde::de::Error as _;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use std::borrow::Cow;

#[derive(Debug, Deserialize)]
struct Line<'a> {
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    #[serde(borrow, default)]
    method: Cow<'a, str>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
}

/// What `OpenCode` asks, with the id its answer needs. Notifications have none and need nothing here.
#[derive(Debug)]
pub struct Asked<'a> {
    pub id: &'a RawValue,
    pub request: Result<Request<'a>, serde_json::Error>,
}

#[derive(Debug)]
pub enum Request<'a> {
    Initialize(Initialize<'a>),
    Ping,
    ListTools,
    CallTool(Call),
    ListResources,
    ReadResource,
    Unknown,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Initialize<'a> {
    #[serde(borrow)]
    pub protocol_version: Cow<'a, str>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "name", content = "arguments", rename_all = "lowercase")]
pub enum Call {
    Show(Show),
    Template(Which),
    Update(Update),
    Theme(Follow),
}

/// A saved template the model wants to read.
#[derive(Debug, Deserialize)]
pub struct Which {
    pub template: Name,
}

/// Asked by the frame: answered once the theme is another than `seen`.
#[derive(Debug, Deserialize)]
pub struct Follow {
    #[serde(default)]
    pub seen: String,
}

/// What to draw.
#[derive(Debug)]
pub enum Draw {
    Once {
        html: String,
    },
    /// `html` is a template, for this time only.
    Filled {
        html: String,
        data: Map<String, Value>,
    },
    Saved {
        template: Name,
        data: Map<String, Value>,
    },
    Save {
        template: Name,
        html: String,
        data: Map<String, Value>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(try_from = "Arguments")]
pub struct Show {
    pub draw: Draw,
    pub height: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct Arguments {
    html: Option<String>,
    template: Option<Name>,
    #[serde(default, deserialize_with = "lenient")]
    data: Option<Map<String, Value>>,
    height: Option<u32>,
}

/// How a saved template gets another design.
#[derive(Debug)]
pub enum Change {
    Edits(Vec<Edit>),
    Whole(String),
    Undo,
}

#[derive(Debug, Deserialize)]
#[serde(try_from = "Changes")]
pub struct Update {
    pub template: Name,
    pub change: Change,
    /// To draw it with, which also shows that it works.
    pub data: Map<String, Value>,
    pub height: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct Changes {
    template: Name,
    #[serde(default, deserialize_with = "lenient")]
    edits: Option<Vec<Edit>>,
    html: Option<String>,
    #[serde(default)]
    undo: bool,
    #[serde(default, deserialize_with = "lenient")]
    data: Option<Map<String, Value>>,
    height: Option<u32>,
}

impl TryFrom<Changes> for Update {
    type Error = &'static str;

    fn try_from(from: Changes) -> Result<Self, Self::Error> {
        let Changes { template, edits, html, undo, data, height } = from;
        let edits = edits.filter(|edits| !edits.is_empty());
        let change = match (edits, html.filter(|html| !html.trim().is_empty()), undo) {
            (Some(edits), None, false) => Change::Edits(edits),
            (None, Some(html), false) => Change::Whole(html),
            (None, None, true) => Change::Undo,
            _ => return Err("give one of edits, html and undo"),
        };
        Ok(Self { template, change, data: data.ok_or("give data too, to draw it with")?, height })
    }
}

/// Some models send an object or a list as its JSON text.
fn lenient<'de, D: serde::Deserializer<'de>, T: DeserializeOwned>(from: D) -> Result<Option<T>, D::Error> {
    match Option::<Value>::deserialize(from)? {
        None => Ok(None),
        Some(Value::String(text)) => serde_json::from_str(&text).map(Some).map_err(D::Error::custom),
        Some(value) => serde_json::from_value(value).map(Some).map_err(D::Error::custom),
    }
}

impl TryFrom<Arguments> for Show {
    type Error = &'static str;

    fn try_from(from: Arguments) -> Result<Self, Self::Error> {
        let Arguments { html, template, data, height } = from;
        let draw = match (template, html.filter(|html| !html.trim().is_empty())) {
            (Some(template), Some(html)) => Draw::Save { template, html, data: data.unwrap_or_default() },
            (Some(template), None) => Draw::Saved { template, data: data.unwrap_or_default() },
            (None, Some(html)) => match data {
                Some(data) => Draw::Filled { html, data },
                None => Draw::Once { html },
            },
            (None, None) => return Err("give html, or template and data"),
        };
        Ok(Self { draw, height })
    }
}

/// `None` for what needs no answer.
pub fn read(line: &str) -> Option<Asked<'_>> {
    let Line { id, method, params } = serde_json::from_str(line).ok()?;
    let params = params.map_or("{}", RawValue::get);
    let request = match &*method {
        // An answer to something this server asked; it asks nothing.
        "" => return None,
        "initialize" => serde_json::from_str(params).map(Request::Initialize),
        "ping" => Ok(Request::Ping),
        "tools/list" => Ok(Request::ListTools),
        "tools/call" => serde_json::from_str(params).map(Request::CallTool),
        "resources/list" => Ok(Request::ListResources),
        "resources/read" => Ok(Request::ReadResource),
        _ => Ok(Request::Unknown),
    };
    Some(Asked { id: id?, request })
}

#[derive(Debug, Clone, Copy)]
#[repr(i32)]
pub enum Code {
    MethodNotFound = -32601,
    InvalidParams = -32602,
}

#[derive(Serialize)]
struct Failure<'a> {
    code: i32,
    message: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Outcome<'a> {
    Result(&'a Value),
    Error(Failure<'a>),
}

#[derive(Serialize)]
struct Answer<'a> {
    jsonrpc: &'static str,
    id: &'a RawValue,
    #[serde(flatten)]
    outcome: Outcome<'a>,
}

/// Sends lines to `OpenCode`. An error means it is gone.
pub struct Out<W: std::io::Write>(pub W);

impl<W: std::io::Write> Out<W> {
    fn line(&mut self, message: &impl Serialize) -> std::io::Result<()> {
        serde_json::to_writer(&mut self.0, message)?;
        self.0.write_all(b"\n")?;
        self.0.flush()
    }

    pub fn result(&mut self, id: &RawValue, result: &Value) -> std::io::Result<()> {
        self.line(&Answer { jsonrpc: "2.0", id, outcome: Outcome::Result(result) })
    }

    pub fn error(&mut self, id: &RawValue, code: Code, message: &str) -> std::io::Result<()> {
        self.line(&Answer { jsonrpc: "2.0", id, outcome: Outcome::Error(Failure { code: code as i32, message }) })
    }

    pub fn tools_changed(&mut self) -> std::io::Result<()> {
        self.line(&serde_json::json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}))
    }
}

#[cfg(test)]
mod tests {
    use super::{Call, Change, Draw, Request, Update, read};

    fn draw(arguments: &str) -> Result<Draw, String> {
        let line = format!(r#"{{"id":1,"method":"tools/call","params":{{"name":"show","arguments":{arguments}}}}}"#);
        match read(&line).map(|asked| asked.request) {
            Some(Ok(Request::CallTool(Call::Show(show)))) => Ok(show.draw),
            other => Err(format!("{other:?}")),
        }
    }

    #[test]
    fn tells_what_to_draw() {
        assert!(matches!(draw(r#"{"html":"<b>"}"#), Ok(Draw::Once { .. })));
        assert!(matches!(draw(r#"{"html":"{{a}}","data":{"a":1}}"#), Ok(Draw::Filled { .. })));
        assert!(
            matches!(draw(r#"{"template":"x","data":"{\"a\":1}"}"#), Ok(Draw::Saved { data, .. }) if data.len() == 1)
        );
        assert!(matches!(draw(r#"{"template":"x","html":"<b>"}"#), Ok(Draw::Save { .. })));
        for bad in ["{}", r#"{"template":"../x"}"#, r#"{"template":"x","data":[1]}"#] {
            assert!(draw(bad).is_err(), "{bad}");
        }
    }

    fn update(arguments: &str) -> Result<Update, String> {
        let line = format!(r#"{{"id":1,"method":"tools/call","params":{{"name":"update","arguments":{arguments}}}}}"#);
        match read(&line).map(|asked| asked.request) {
            Some(Ok(Request::CallTool(Call::Update(update)))) => Ok(update),
            other => Err(format!("{other:?}")),
        }
    }

    #[test]
    fn tells_what_to_change() -> Result<(), String> {
        let edits = update(r#"{"template":"x","data":{},"edits":[{"old":"a","new":"b"}],"html":""}"#)?;
        assert!(matches!(edits.change, Change::Edits(_)));
        let as_text = update(r#"{"template":"x","data":{},"edits":"[{\"old\":\"a\",\"new\":\"b\"}]"}"#)?;
        assert!(matches!(as_text.change, Change::Edits(_)));
        assert!(matches!(update(r#"{"template":"x","data":{},"html":"<b>"}"#)?.change, Change::Whole(_)));
        assert!(matches!(update(r#"{"template":"x","data":{},"undo":true,"edits":[]}"#)?.change, Change::Undo));
        for bad in [
            r#"{"template":"x","data":{}}"#,
            r#"{"template":"x","undo":true}"#,
            r#"{"data":{},"undo":true}"#,
            r#"{"template":"x","data":{},"undo":true,"html":"<b>"}"#,
        ] {
            assert!(update(bad).is_err(), "{bad}");
        }
        Ok(())
    }

    #[test]
    fn notifications_need_no_answer() {
        assert!(read(r#"{"method":"notifications/initialized"}"#).is_none());
        assert!(read("nonsense").is_none());
    }
}
