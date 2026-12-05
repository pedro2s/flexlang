// Teste 62: RFC-050 — `match` como expressão (let, argumento e return)
enum E {
    X(Int),
    Y
}

func dobro(n: Int) -> Int {
    return n * 2;
}

func f(e: E) -> Int {
    return match e {
        E.X(n) { n * 2 },
        E.Y { 0 }
    };
}

let e = E.X(5);
let v = match e {
    E.X(n) { n + 1 },
    E.Y { 0 }
};
print(v);
let w = dobro(match e {
    E.X(n) { n },
    E.Y { 0 }
});
print(w);
print(f(e));
