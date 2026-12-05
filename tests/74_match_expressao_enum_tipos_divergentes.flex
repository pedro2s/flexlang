// Teste 74: RFC-050 §3.3 — enum B vs enum A em match de expressão (negativo)
enum A {
    X,
    Y
}

enum B {
    P
}

let e = A.X;
let v = match e {
    A.X { B.P },
    A.Y { A.X }
};
