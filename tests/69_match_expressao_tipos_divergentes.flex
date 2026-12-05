// Teste 69: RFC-050 §3.3 — tipos divergentes (Array<Int> vs Array<Float>) em match de expressão
enum E {
    X,
    Y
}

let e = E.X;
let v = match e {
    E.X { [1, 2] },
    E.Y { [1.5, 2.5] }
};
