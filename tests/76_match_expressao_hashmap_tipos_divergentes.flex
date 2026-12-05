// Teste 76: RFC-050 §3.3 — HashMap<String, Int> vs HashMap<String, String> em match de expressão (negativo)
enum E {
    X,
    Y
}

let m1: HashMap<String, Int> = HashMap.new();
let m2: HashMap<String, String> = HashMap.new();

let e = E.X;
let v = match e {
    E.X { m1 },
    E.Y { m2 }
};
