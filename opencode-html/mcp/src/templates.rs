//! Named layouts, so that the same kind of thing always looks the same. A file each, in Jinja.

use minijinja::{AutoEscape, Environment, UndefinedBehavior};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::{fmt, fs, io};

/// Come with the server; a file of the same name replaces one.
const BUILT_IN: [(&str, &str, &str); 1] = [(
    "issues",
    "{issues:[{key,title,status,type,priority,assignee,url,summary,due,updated,labels:[]}]}",
    include_str!("../templates/issues.html"),
)];

/// The first line of a file says which data it takes.
const HEAD: (&str, &str) = ("{# data: ", " #}\n");

/// Also a file name, so it has only a-z, 0-9 and dashes.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(try_from = "String")]
pub struct Name(String);

impl TryFrom<String> for Name {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
        if (1..=40).contains(&text.len()) && text.bytes().all(plain) {
            Ok(Self(text))
        } else {
            Err("a template's name is 1 to 40 of a-z, 0-9 and -")
        }
    }
}

impl fmt::Display for Name {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Which keys some data has: `{issues:[{key,title}]}`.
pub fn shape(data: &Map<String, Value>) -> String {
    const LONGEST: usize = 300;
    let mut text = String::new();
    write_map(&mut text, data);
    if text.len() > LONGEST {
        let end = (0..=LONGEST).rev().find(|&at| text.is_char_boundary(at)).unwrap_or(0);
        text.truncate(end);
        text.push('…');
    }
    // It goes in a Jinja comment.
    text.replace('#', "")
}

fn write_map(text: &mut String, map: &Map<String, Value>) {
    text.push('{');
    for (index, (key, value)) in map.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(key);
        match value {
            Value::Object(inner) => {
                text.push(':');
                write_map(text, inner);
            }
            Value::Array(items) => {
                text.push_str(":[");
                if let Some(Value::Object(inner)) = items.first() {
                    write_map(text, inner);
                }
                text.push(']');
            }
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }
    text.push('}');
}

/// Fills a template in. The error says where in it something is wrong.
pub fn render(source: &str, data: &Map<String, Value>) -> Result<String, minijinja::Error> {
    let mut jinja = Environment::new();
    jinja.set_auto_escape_callback(|_| AutoEscape::Html);
    jinja.set_undefined_behavior(UndefinedBehavior::Chainable);
    jinja.render_str(source, data)
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    fn file(&self, Name(name): &Name) -> PathBuf {
        self.dir.join(format!("{name}.html"))
    }

    /// The template's Jinja, if there is one of that name.
    pub fn load(&self, name: &Name) -> io::Result<Option<String>> {
        match fs::read_to_string(self.file(name)) {
            Ok(source) => Ok(Some(source)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                Ok(BUILT_IN.iter().find(|(known, ..)| *known == name.0).map(|(.., source)| (*source).to_owned()))
            }
            Err(err) => Err(err),
        }
    }

    pub fn save(&self, name: &Name, source: &str, shape: &str) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let next = self.dir.join(format!(".{name}.{}", std::process::id()));
        fs::write(&next, format!("{}{shape}{}{source}", HEAD.0, HEAD.1))?;
        fs::rename(next, self.file(name))
    }

    /// Every template with the data it takes, for the model: `issues{issues:[…]}`.
    pub fn brief(&self) -> String {
        let mut all: BTreeMap<String, String> =
            BUILT_IN.iter().map(|(name, shape, _)| ((*name).to_owned(), (*shape).to_owned())).collect();
        let files = fs::read_dir(&self.dir).into_iter().flatten().flatten();
        for path in files.map(|file| file.path()).filter(|path| path.extension().is_some_and(|end| end == "html")) {
            let Some(name) = path.file_stem().and_then(|name| Name::try_from(name.to_str()?.to_owned()).ok()) else {
                continue;
            };
            let Ok(source) = fs::read_to_string(&path) else { continue };
            let shape =
                source.strip_prefix(HEAD.0).and_then(|rest| rest.split_once(HEAD.1)).map_or("", |(shape, _)| shape);
            all.insert(name.0, shape.to_owned());
        }
        all.into_iter().map(|(name, shape)| name + &shape).collect::<Vec<_>>().join("; ")
    }
}

#[cfg(test)]
mod tests {
    use super::{BUILT_IN, Name, Store, render, shape};
    use serde_json::{Map, Value, json};

    fn map(value: Value) -> Map<String, Value> {
        if let Value::Object(map) = value { map } else { Map::new() }
    }

    #[test]
    fn shapes() {
        let data = map(json!({"title": "x", "people": [{"name": "a", "tags": ["b"]}], "at": {"x": 1}, "none": []}));
        assert_eq!(shape(&data), "{title,people:[{name,tags:[]}],at:{x},none:[]}");
        assert!(shape(&map(json!({"é".repeat(400): 1}))).chars().count() <= 151);
    }

    #[test]
    fn escapes_values() {
        let data = map(json!({"x": "<b>&"}));
        assert_eq!(render("{{ x }}{{ missing.deep }}", &data).ok().as_deref(), Some("&lt;b&gt;&amp;"));
        assert_eq!(render("{{ x|tojson }}", &data).ok().as_deref(), Some(r#""\u003cb\u003e\u0026""#));
        assert!(render("{% for %}", &data).is_err());
    }

    #[test]
    fn issues_fill_in() -> Result<(), minijinja::Error> {
        let [(.., source)] = BUILT_IN;
        let data = json!({"issues": [
            {"key": "AB-1", "title": "<One>", "status": "Done", "labels": ["x"], "priority": "High"},
            {"key": "AB-2", "title": "Two"},
        ]});
        let html = render(source, &map(data))?;
        assert_eq!(html.matches("class=\"issue\"").count(), 2);
        assert!(html.contains("right badge success\">Done") && html.contains("&lt;One&gt;"));
        assert_eq!(html.matches("row meta").count(), 1);
        Ok(())
    }

    #[test]
    fn saves_and_lists() -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("oc-html-test-{}", std::process::id()));
        let store = Store::new(dir.join("templates"));
        let name = Name::try_from("trip".to_owned())?;
        assert!(store.load(&name)?.is_none());
        store.save(&name, "<b>{{ to }}</b>", "{to}")?;
        let saved = store.load(&name)?.unwrap_or_default();
        assert_eq!(render(&saved, &map(json!({"to": "Goa"})))?.trim(), "<b>Goa</b>");
        assert!(store.brief().ends_with("; trip{to}"), "{}", store.brief());
        assert!(store.load(&Name::try_from("issues".to_owned())?)?.is_some());
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
