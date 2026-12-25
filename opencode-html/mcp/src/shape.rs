//! Which keys a template's data has, as the model reads it: `{issues:[{key,title,labels:[]}]}`.

use serde_json::{Map, Value};
use std::fmt;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Shape(Vec<(String, Kind)>);

#[derive(Debug, Clone, PartialEq, Eq)]
enum Kind {
    Plain,
    Map(Shape),
    /// What its items have; nothing for plain ones.
    List(Shape),
}

impl Shape {
    pub fn of(data: &Map<String, Value>) -> Self {
        Self(data.iter().map(|(key, value)| (key.replace('#', ""), Kind::of(value))).collect())
    }

    /// Reads what `to_string` wrote. `None` for anything else.
    pub fn parse(text: &str) -> Option<Self> {
        let (shape, rest) = Self::read(text)?;
        rest.is_empty().then_some(shape)
    }

    fn read(text: &str) -> Option<(Self, &str)> {
        let mut rest = text.strip_prefix('{')?;
        let mut fields = Vec::new();
        loop {
            if let Some(after) = rest.strip_prefix('}') {
                return Some((Self(fields), after));
            }
            let (key, after) = rest.split_at_checked(rest.find([',', ':', '{', '}', '[', ']'])?)?;
            if key.is_empty() {
                return None;
            }
            let (kind, after) = match after.strip_prefix(':') {
                None => (Kind::Plain, after),
                Some(list) if list.starts_with('[') => {
                    let items = list.strip_prefix('[')?;
                    let (shape, after) =
                        if items.starts_with('{') { Self::read(items)? } else { (Self::default(), items) };
                    (Kind::List(shape), after.strip_prefix(']')?)
                }
                Some(map) => {
                    let (shape, after) = Self::read(map)?;
                    (Kind::Map(shape), after)
                }
            };
            fields.push((key.to_owned(), kind));
            rest = after.strip_prefix(',').unwrap_or(after);
        }
    }

    /// Without the keys a template's text doesn't name.
    pub fn used_in(self, html: &str) -> Self {
        let kept = self.0.into_iter().filter(|(key, _)| html.contains(key.as_str()));
        Self(kept.map(|(key, kind)| (key, kind.used_in(html))).collect())
    }

    /// With the keys of `other` too.
    pub fn and(mut self, other: Self) -> Self {
        for (key, kind) in other.0 {
            match self.0.iter_mut().find(|(known, _)| *known == key) {
                Some((_, known)) => *known = std::mem::replace(known, Kind::Plain).and(kind),
                None => self.0.push((key, kind)),
            }
        }
        self
    }
}

impl Kind {
    fn of(value: &Value) -> Self {
        match value {
            Value::Object(map) => Self::Map(Shape::of(map)),
            Value::Array(items) => {
                Self::List(items.iter().filter_map(Value::as_object).map(Shape::of).fold(Shape::default(), Shape::and))
            }
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => Self::Plain,
        }
    }

    fn used_in(self, html: &str) -> Self {
        match self {
            Self::Plain => Self::Plain,
            Self::Map(shape) => Self::Map(shape.used_in(html)),
            Self::List(shape) => Self::List(shape.used_in(html)),
        }
    }

    fn and(self, other: Self) -> Self {
        match (self, other) {
            (Self::Map(one), Self::Map(two)) => Self::Map(one.and(two)),
            (Self::List(one), Self::List(two)) => Self::List(one.and(two)),
            // Empty this time
            (known, Self::Plain) => known,
            (_, other) => other,
        }
    }
}

impl fmt::Display for Shape {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("{")?;
        for (index, (key, kind)) in self.0.iter().enumerate() {
            if index > 0 {
                f.write_str(",")?;
            }
            f.write_str(key)?;
            match kind {
                Kind::Plain => {}
                Kind::Map(shape) => write!(f, ":{shape}")?,
                Kind::List(Shape(fields)) if fields.is_empty() => f.write_str(":[]")?,
                Kind::List(shape) => write!(f, ":[{shape}]")?,
            }
        }
        f.write_str("}")
    }
}

#[cfg(test)]
mod tests {
    use super::Shape;
    use serde_json::{Map, Value, json};

    fn of(value: Value) -> Shape {
        Shape::of(&if let Value::Object(map) = value { map } else { Map::new() })
    }

    #[test]
    fn tells_the_keys_of_every_item() {
        let shape = of(json!({"title": "x", "people": [{"name": "a"}, {"tags": ["b"]}], "at": {"x": 1}, "none": []}));
        assert_eq!(shape.to_string(), "{title,people:[{name,tags:[]}],at:{x},none:[]}");
    }

    #[test]
    fn reads_what_it_wrote() {
        for text in ["{}", "{a}", "{title,people:[{name,tags:[]}],at:{x},none:[]}"] {
            assert_eq!(Shape::parse(text).map(|shape| shape.to_string()).as_deref(), Some(text));
        }
        for bad in ["", "{a", "{a:[{b}", "{a}b", "{,}", "{a:b}"] {
            assert_eq!(Shape::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_new_design_keeps_the_keys_it_uses() {
        let old = of(json!({"issues": [{"key": 1, "due": 1, "labels": ["x"]}]}));
        let data = of(json!({"issues": [{"key": 1, "url": 1, "labels": null}]}));
        let new = old.used_in("{% for i in issues %}{{ i.key }}{{ i.labels }}{% endfor %}").and(data);
        assert_eq!(new.to_string(), "{issues:[{key,labels:[],url}]}");
    }
}
