// Teste 73: RFC-050 §3.3 — Box<Int> vs Box<Int> em match de expressão (positivo)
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
    E.Y { Box { value: 2 } }
};
print(v.value);
