// Teste 57: Generics — casos negativos (RFC-047 §8)
// Bound não satisfeito: `Nada` não implementa `Printable`.

trait Printable {
    func show() -> String;
}

struct Nada {
    x: Int
}

func mostrar<T: Printable>(v: T) -> Int {
    return 1;
}

let n = Nada { x: 1 };
print(mostrar(n));
