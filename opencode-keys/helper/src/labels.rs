//! The letters shown on things that can be picked.

/// Easiest keys to reach first.
const KEYS: [char; 14] = ['s', 'a', 'd', 'f', 'j', 'k', 'l', 'e', 'w', 'c', 'm', 'p', 'g', 'h'];

/// `count` labels, none the start of another, so a label is complete as soon as it matches.
pub fn labels(count: usize) -> Vec<String> {
    let mut all = vec![String::new()];
    let mut next = 0;
    while all.len() - next < count || all.len() == 1 {
        let Some(stem) = all.get(next).map(String::len) else { break };
        for key in KEYS {
            let mut label = String::with_capacity(stem + 1);
            label.push(key);
            if let Some(stem) = all.get(next) {
                label.push_str(stem);
            }
            all.push(label);
        }
        next += 1;
    }
    let mut picked: Vec<String> =
        all.drain(next..).take(count).map(|label| label.chars().rev().collect()).collect();
    // Neighbours in the list get different first letters.
    picked.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.chars().rev().cmp(b.chars().rev())));
    picked
}

#[cfg(test)]
mod tests {
    use super::labels;

    #[test]
    fn none_starts_another() {
        for count in [0, 1, 5, 14, 15, 40, 196, 197, 500] {
            let all = labels(count);
            assert_eq!(all.len(), count);
            for (i, a) in all.iter().enumerate() {
                assert_ne!(a, "");
                assert!(all.iter().enumerate().all(|(j, b)| i == j || !b.starts_with(a.as_str())), "{a} in {count}");
            }
        }
    }

    #[test]
    fn short_when_few() {
        assert!(labels(14).iter().all(|label| label.len() == 1));
        assert!(labels(190).iter().all(|label| label.len() <= 2));
    }
}
