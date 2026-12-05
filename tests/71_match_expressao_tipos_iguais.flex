// Teste 71: RFC-050 §3.3 — tipos iguais (struct P) em match de expressão são aceitos
struct P {
    v: Int
}

enum E {
    X,
    Y
}

let e = E.X;
let v = match e {
    E.X { P { v: 1 } },
    E.Y { P { v: 2 } }
};
print(v.v);
