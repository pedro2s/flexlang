// Teste 59: trait como tipo — casos negativos (RFC-048 §6)
// Struct sem `impl` do trait não é aceita onde `dyn Trait` é esperado.

trait Shape {
    func area() -> Int;
}

struct SemImpl {
    x: Int
}

func describe(s: dyn Shape) -> Int {
    return s.area();
}

let n = SemImpl { x: 1 };
print(describe(n));
