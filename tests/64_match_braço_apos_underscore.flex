// Teste 64: RFC-050 §3.1 — braço depois de `_` é erro (inalcançável)
enum S {
    A,
    B
}

func f(s: S) -> Void {
    match s {
        _ { print("outro"); },
        S.A { print("a"); }
    }
}
