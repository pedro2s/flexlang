// Teste 63: RFC-050 §3.1 — `_` em match já exaustivo é erro (braço inalcançável)
enum S {
    A,
    B
}

func f(s: S) -> Void {
    match s {
        S.A { print("a"); },
        S.B { print("b"); },
        _ { print("outro"); }
    }
}
