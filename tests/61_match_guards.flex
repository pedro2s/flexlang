// Teste 61: RFC-050 — guards `if <cond>` (o padrão já casou e o binding está disponível)
enum Transacao {
    Pix(Float),
    Cartao(Int),
    Outro
}

func f(t: Transacao) -> Void {
    match t {
        Transacao.Pix(x) if x > 1000.0 { print("pix alto"); },
        Transacao.Pix(x) if x > 500.0 { print("pix medio"); },
        Transacao.Pix(x) { print("pix"); },
        Transacao.Cartao(c) { print("cartao"); },
        _ { print("outro"); }
    }
}

let p1 = Transacao.Pix(2000.0);
let p2 = Transacao.Pix(700.0);
let p3 = Transacao.Pix(10.0);
let c1 = Transacao.Cartao(5);
let o1 = Transacao.Outro;
f(p1);
f(p2);
f(p3);
f(c1);
f(o1);
