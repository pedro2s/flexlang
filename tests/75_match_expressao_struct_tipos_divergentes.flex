// Teste 75: RFC-050 §3.3 — struct P vs struct Q em match de expressão (negativo)
struct P {
    x: Int
}

struct Q {
    x: String
}

enum E {
    X,
    Y
}

let e = E.X;
let v = match e {
    E.X { P { x: 1 } },
    E.Y { Q { x: "a" } }
};
