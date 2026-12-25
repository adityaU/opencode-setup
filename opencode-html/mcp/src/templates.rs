//! Named layouts, so that the same kind of thing always looks the same. A file each, in Jinja.

use crate::shape::Shape;
use minijinja::{AutoEscape, Environment, UndefinedBehavior};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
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

/// A layout and which data it takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Template {
    shape: String,
    pub html: String,
}

impl Template {
    pub fn new(html: String, data: &Map<String, Value>) -> Self {
        Self { shape: brief(&Shape::of(data)), html }
    }

    /// Another design for the same data. `data` may lack what an item only sometimes has, so the old keys count too.
    pub fn redesigned(&self, html: String, data: &Map<String, Value>) -> Self {
        let old = Shape::parse(&self.shape).unwrap_or_default().used_in(&html);
        Self { shape: brief(&old.and(Shape::of(data))), html }
    }

    fn read(file: String) -> Self {
        match file.strip_prefix(HEAD.0).and_then(|rest| rest.split_once(HEAD.1)) {
            Some((shape, html)) => Self { shape: shape.to_owned(), html: html.to_owned() },
            None => Self { shape: String::new(), html: file },
        }
    }
}

/// One replacement in a template's text.
#[derive(Debug, Deserialize)]
pub struct Edit {
    old: String,
    new: String,
}

/// All of them, or what is wrong with one.
pub fn edited(html: &str, edits: &[Edit]) -> Result<String, String> {
    edits.iter().try_fold(html.to_owned(), |html, Edit { old, new }| match html.matches(old.as_str()).count() {
        1 => Ok(html.replacen(old.as_str(), new, 1)),
        0 => Err(format!("Nothing saved: the template has no {old:?}")),
        times => {
            Err(format!("Nothing saved: the template has {old:?} {times} times, so send more of the text around it"))
        }
    })
}

/// Short enough for the tool's description.
fn brief(shape: &Shape) -> String {
    const LONGEST: usize = 300;
    let mut text = shape.to_string();
    if text.len() > LONGEST {
        let end = (0..=LONGEST).rev().find(|&at| text.is_char_boundary(at)).unwrap_or(0);
        text.truncate(end);
        text.push('…');
    }
    text
}

/// Fills a template in. The error says where in it something is wrong.
pub fn render(source: &str, data: &Map<String, Value>) -> Result<String, minijinja::Error> {
    let mut jinja = Environment::new();
    jinja.set_auto_escape_callback(|_| AutoEscape::Html);
    jinja.set_undefined_behavior(UndefinedBehavior::Chainable);
    jinja.render_str(source, data)
}

fn read(file: &Path) -> io::Result<Option<Template>> {
    match fs::read_to_string(file) {
        Ok(text) => Ok(Some(Template::read(text))),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn file(&self, Name(name): &Name) -> PathBuf {
        self.dir.join(format!("{name}.html"))
    }

    fn previous_file(&self, name: &Name) -> PathBuf {
        self.dir.join(format!(".{name}.previous"))
    }

    pub fn load(&self, name: &Name) -> io::Result<Option<Template>> {
        let built_in = || BUILT_IN.iter().find(|(known, ..)| *known == name.0);
        Ok(read(&self.file(name))?.or_else(|| {
            built_in().map(|(_, shape, html)| Template { shape: (*shape).to_owned(), html: (*html).to_owned() })
        }))
    }

    /// What the last `save` replaced.
    pub fn previous(&self, name: &Name) -> io::Result<Option<Template>> {
        read(&self.previous_file(name))
    }

    /// Keeps the one it replaces, so saving `previous` undoes this.
    pub fn save(&self, name: &Name, template: &Template) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        if let Some(old) = self.load(name)?.filter(|old| old.html != template.html) {
            self.write(name, &self.previous_file(name), &old)?;
        }
        self.write(name, &self.file(name), template)
    }

    /// Never leaves half a file.
    fn write(&self, name: &Name, file: &Path, Template { shape, html }: &Template) -> io::Result<()> {
        let next = self.dir.join(format!(".{name}.{}", std::process::id()));
        fs::write(&next, format!("{}{shape}{}{html}", HEAD.0, HEAD.1))?;
        fs::rename(next, file)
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
            let Ok(Some(template)) = read(&path) else { continue };
            all.insert(name.0, template.shape);
        }
        all.into_iter().map(|(name, shape)| name + &shape).collect::<Vec<_>>().join("; ")
    }
}

#[cfg(test)]
mod tests {
    use super::{BUILT_IN, Edit, Name, Store, Template, edited, render};
    use crate::shape::Shape;
    use serde_json::{Map, Value, json};

    fn map(value: Value) -> Map<String, Value> {
        if let Value::Object(map) = value { map } else { Map::new() }
    }

    #[test]
    fn long_shapes_are_cut() {
        assert!(Template::new(String::new(), &map(json!({"é".repeat(400): 1}))).shape.chars().count() <= 151);
    }

    #[test]
    fn built_in_shapes_can_be_read() {
        for (name, shape, _) in BUILT_IN {
            assert_eq!(Shape::parse(shape).map(|shape| shape.to_string()).as_deref(), Some(shape), "{name}");
        }
    }

    #[test]
    fn edits_need_one_place() {
        let edit = |old: &str, new: &str| Edit { old: old.to_owned(), new: new.to_owned() };
        assert_eq!(edited("<b>a</b>", &[edit("<b>", "<i>"), edit("</b>", "</i>")]).as_deref(), Ok("<i>a</i>"));
        for old in ["x", "b", ""] {
            assert!(edited("<b>a</b>", &[edit(old, "y")]).is_err(), "{old}");
        }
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
        assert!(store.load(&name)?.is_none() && store.previous(&name)?.is_none());
        let first = Template::new("<b>{{ to }}</b>".to_owned(), &map(json!({"to": "Goa"})));
        store.save(&name, &first)?;
        assert_eq!(store.load(&name)?.as_ref(), Some(&first));
        assert!(store.brief().ends_with("; trip{to}"), "{}", store.brief());
        assert!(store.previous(&name)?.is_none());

        let second = first.redesigned("<i>{{ to }}{{ by }}</i>".to_owned(), &map(json!({"by": "train"})));
        store.save(&name, &second)?;
        assert!(store.brief().ends_with("; trip{to,by}"), "{}", store.brief());
        assert_eq!(store.previous(&name)?.as_ref(), Some(&first));
        store.save(&name, &first)?;
        assert_eq!((store.load(&name)?, store.previous(&name)?), (Some(first), Some(second)));

        // One that comes with the server is still there after a change
        let issues = Name::try_from("issues".to_owned())?;
        let built_in = store.load(&issues)?.ok_or("no issues")?;
        store.save(&issues, &built_in.redesigned("{{ issues }}".to_owned(), &Map::new()))?;
        assert_eq!(store.previous(&issues)?, Some(built_in));
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
