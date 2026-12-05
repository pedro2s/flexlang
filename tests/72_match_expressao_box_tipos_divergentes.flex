// Teste 72: RFC-050 §3.3 — Box<Int> vs Box<String> em match de expressão (negativo)
struct Box<T> {
    value: T
}

enum E {
    X,
    Y
}

let e = E.X;
let v = match e {
    E.X { Box { value: 1 } },
    E.Y { Box { value: "texto" } }
};
