// Teste 79: RFC-051 §6.3 — recursão mútua. O ponto fixo da análise de efeito
// deve propagar "suspensivo" entre funções que se chamam mutuamente, tanto no
// caso de funções puras quanto através de dispatch dinâmico (`dyn Trait`,
// RFC-048).

// --- recursão mútua entre funções puras ---
func is_even(n: Int) -> Bool {
    if n == 0 {
        return true;
    }
    return is_odd(n - 1);
}

func is_odd(n: Int) -> Bool {
    if n == 0 {
        return false;
    }
    return is_even(n - 1);
}

print(is_even(10)); // true
print(is_odd(10));  // false
print(is_even(7));  // false
print(is_odd(7));   // true

// --- recursão mútua através de `dyn Trait` ---
// even/odd se chamam mutuamente via self; a chamada externa usa dispatch
// dinâmico, exercitando a análise de efeito em método de trait object.
trait Parity {
    func even(n: Int) -> Bool;
    func odd(n: Int) -> Bool;
}

struct P { tag: Int }

impl Parity for P {
    func even(self, n: Int) -> Bool {
        if n == 0 {
            return true;
        }
        return self.odd(n - 1);
    }
    func odd(self, n: Int) -> Bool {
        if n == 0 {
            return false;
        }
        return self.even(n - 1);
    }
}

let p: dyn Parity = P { tag: 1 };
print(p.even(8));  // true
print(p.odd(8));   // false
print(p.even(9));  // false
print(p.odd(9));   // true
