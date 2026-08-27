enum Color {
    Red,
    Green,
    Blue,
    Other
}

// Nota: os braços atribuem a uma variável em vez de dar `return` direto porque
// um `match` exaustivo como statement terminal de função gera Go sem `return`
// final ("missing return") — o Go não reconhece type-switch sem `default` como
// terminante. Ver walkthrough desta RFC.
func classify(c: Color) -> Int {
    let mut code = 0;
    match c {
        Color.Red {
            code = 1;
        },
        Color.Green {
            code = 2;
        },
        Color.Blue {
            code = 3;
        },
        Color.Other {
            code = 0;
        }
    }
    return code;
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
