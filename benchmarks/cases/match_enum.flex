enum Color {
    Red,
    Green,
    Blue,
    Other
}

func classify(c: Color) -> Int {
    match c {
        Color.Red {
            return 1;
        },
        Color.Green {
            return 2;
        },
        Color.Blue {
            return 3;
        },
        Color.Other {
            return 0;
        }
    }
}

func main() {
    let colors = [Color.Red, Color.Green, Color.Blue, Color.Other];
    let mut total = 0;
    let mut i = 0;
    while i < 50000 {
        for c in colors {
            total = total + classify(c);
        }
        i = i + 1;
    }
    print(total);
}

main();
