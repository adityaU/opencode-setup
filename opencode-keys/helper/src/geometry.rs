//! Rectangles in screen points.

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn right(self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(self) -> f64 {
        self.y + self.h
    }

    pub fn center(self) -> (f64, f64) {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    pub fn area(self) -> f64 {
        self.w * self.h
    }

    pub fn is_empty(self) -> bool {
        self.w <= 0.0 || self.h <= 0.0
    }

    pub fn contains(self, (x, y): (f64, f64)) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }

    /// The shared part, or `None` when they don't overlap.
    pub fn intersect(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let shared = Self { x, y, w: self.right().min(other.right()) - x, h: self.bottom().min(other.bottom()) - y };
        (!shared.is_empty()).then_some(shared)
    }

    /// Whether both are on one line, one after the other.
    pub fn is_beside(self, other: Self) -> bool {
        let level = (self.center().1 - other.center().1).abs() < self.h.min(other.h) / 2.0;
        level && (self.right() <= other.x + 1.0 || other.right() <= self.x + 1.0)
    }

    /// The smallest one around both.
    pub fn union(self, other: Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        Self { x, y, w: self.right().max(other.right()) - x, h: self.bottom().max(other.bottom()) - y }
    }

    /// Whether both cover nearly the same place, as a button and the group wrapping it do.
    pub fn is_near(self, other: Self) -> bool {
        const SLACK: f64 = 3.0;
        (self.x - other.x).abs() <= SLACK
            && (self.y - other.y).abs() <= SLACK
            && (self.right() - other.right()).abs() <= SLACK
            && (self.bottom() - other.bottom()).abs() <= SLACK
    }
}

#[cfg(test)]
mod tests {
    use super::Rect;

    #[test]
    fn overlap() {
        let a = Rect { x: 0.0, y: 0.0, w: 10.0, h: 10.0 };
        let b = Rect { x: 5.0, y: 8.0, w: 10.0, h: 10.0 };
        assert_eq!(a.intersect(b), Some(Rect { x: 5.0, y: 8.0, w: 5.0, h: 2.0 }));
        assert_eq!(a.intersect(Rect { x: 10.0, ..a }), None);
    }
}
