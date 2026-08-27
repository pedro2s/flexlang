// Teste 56: Generics de usuário (RFC-047)
// Cobre struct/enum/func/impl/trait genéricos, inferência de argumentos de tipo
// no site de chamada e substituição no acesso a campo.

struct Box<T> {
    value: T
}

struct Page<T> {
    items: [T],
    total: Int
}

impl<T> Box<T> {
    func get(self) -> T {
        return self.value;
    }
}

func identidade<T>(x: T) -> T {
    return x;
}

func primeiro<T>(items: [T]) -> T {
    return items[0];
}

// --- struct genérica: T inferido do valor do campo ---
let inteiro = Box { value: 42 };
print(inteiro.get());

let texto = Box { value: "flexlang" };
print(texto.get());

// --- inferência estrutural: [T] a partir de lista ---
let pagina = Page { items: [10, 20, 30], total: 3 };
print(pagina.total);
print(primeiro(pagina.items));

// --- função genérica: T inferido do argumento ---
print(identidade(7));
print(identidade("ok"));

// --- o tipo substituído é verificado a jusante ---
let n: Int = inteiro.get();
print(n + 1);

let s: String = texto.get();
print(s);
