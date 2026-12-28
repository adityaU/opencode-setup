//! The letters shown on things that can be picked, as in the terminal.

const LETTERS: &str = "asdfghjklqwertyuiopzxcvbnm";

/// Up to `count` labels, none the start of another, so a label is complete as soon as it matches.
pub fn labels(count: usize) -> impl Iterator<Item = String> {
    let short = count <= LETTERS.len();
    let singles = LETTERS.chars().filter(move |_| short).map(String::from);
    let pairs = LETTERS.chars().filter(move |_| !short).flat_map(|a| LETTERS.chars().map(move |b| String::from_iter([a, b])));
    singles.chain(pairs).take(count)
}

#[cfg(test)]
mod tests {
    use super::labels;

    #[test]
    fn none_starts_another() {
        for count in [0, 1, 5, 26, 27, 40, 500, 676] {
            let all: Vec<String> = labels(count).collect();
            assert_eq!(all.len(), count);
            assert!(all.iter().enumerate().all(|(i, a)| all.iter().enumerate().all(|(j, b)| i == j || !b.starts_with(a.as_str()))));
        }
        assert_eq!(labels(3).collect::<String>(), "asd");
        assert_eq!(labels(27).nth(26).as_deref(), Some("sa"));
        assert_eq!(labels(1000).count(), 676);
    }
}
