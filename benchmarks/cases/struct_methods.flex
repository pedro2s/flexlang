struct Point {
    x: Int,
    y: Int
}

impl Point {
    func distance_sq(self, other: Point) -> Int {
        let dx = self.x - other.x;
        let dy = self.y - other.y;
        return dx * dx + dy * dy;
    }
}

func main() {
    let p1 = Point { x: 10, y: 20 };
    let p2 = Point { x: 30, y: 40 };
    let mut total = 0;
    let mut i = 0;
    while i < 100000 {
        total = total + p1.distance_sq(p2);
        i = i + 1;
    }
    print(total);
}

main();
