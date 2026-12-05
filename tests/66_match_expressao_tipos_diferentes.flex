// Teste 66: RFC-050 §3.3 — braços de tipos diferentes em match de expressão
enum E {
    X(Int),
    Y
}

let e = E.X(5);
let v = match e {
    E.X(n) { n + 1 },
    E.Y { "texto" }
};
