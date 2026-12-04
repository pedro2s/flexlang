// Teste 65: RFC-050 §3.2 — só braços com guard, sem `_`, exige `_`
enum T {
    Pix(Float),
    Cartao(Int)
}

func f(t: T) -> Void {
    match t {
        T.Pix(x) if x > 1.0 { print("pix"); },
        T.Cartao(c) if c > 1 { print("cartao"); }
    }
}
