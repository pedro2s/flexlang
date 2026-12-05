// Teste 68: RFC-050 §3.3 — `match` como expressão com wildcard `_`
enum Conta {
    Corrente(Float),
    Poupanca(Float)
}

let c1 = Conta.Corrente(0.05);
let v = match c1 {
    Conta.Corrente(taxa) { taxa },
    _ { 0.02 }
};
print(v);
