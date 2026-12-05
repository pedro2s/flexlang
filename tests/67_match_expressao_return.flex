// Teste 67: RFC-050 §3.3 — `return` dentro de braço de match usado como expressão
enum E {
    X(Int),
    Y
}

func f(e: E) -> Int {
    return match e {
        E.X(n) { return n; },
        E.Y { 0 }
    };
}
