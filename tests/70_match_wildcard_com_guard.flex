// Teste 70: RFC-050 §3.1/§3.2 — wildcard com guard não conta para exaustividade
enum S {
    A,
    B
}

func f(s: S) -> Void {
    match s {
        S.A { print("a"); },
        _ if true { print("outro"); }
    }
}
