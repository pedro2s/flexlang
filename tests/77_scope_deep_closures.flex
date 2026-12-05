// Teste 77: RFC-051 §6.4 — escopo profundo, sombreamento e captura por iteração.
// Garante que a análise de escopo/slots (Parte 2 da RFC) preserve a semântica
// de closures em profundidade 2+, shadowing de nomes, recursão e `for`.

// --- captura em profundidade 3 (closure dentro de closure dentro de closure) ---
func externo() -> Int {
    let a = 1;
    let b = 2;
    let c = 3;
    let nivel1 = || {
        let d = a + b;
        let nivel2 = || {
            let e = c * 10;
            let nivel3 = || {
                return a + b + c + d + e;
            };
            let r3: Int = nivel3();
            return r3;
        };
        let r2: Int = nivel2();
        return r2;
    };
    let r1: Int = nivel1();
    return r1;
}
print(externo()); // 1+2+3+3+30 = 39

// --- sombreamento de nome em múltiplos níveis ---
func sombreamento() -> Int {
    let x = 10;
    let f = || {
        let x = 100;
        let g = || {
            let x = 1000;
            return x;
        };
        return g() + x; // 1000 + 100
    };
    return f() + x; // 1100 + 10
}
print(sombreamento()); // 1110

// --- recursão: função nomeada + closure que a invoca ---
func fat(n: Int) -> Int {
    if n <= 1 {
        return 1;
    }
    return n * fat(n - 1);
}

func usa_recursao() -> Int {
    let base = 3;
    let calc = |k: Int| {
        return fat(k) + base;
    };
    return calc(4) + calc(5); // (24+3) + (120+3)
}
print(usa_recursao()); // 150

// --- `for` com variável de laço capturada por iteração ---
func laco() -> Int {
    let mut total = 0;
    for i in 0..4 {
        let quad = || {
            return i * i;
        };
        total = total + quad();
    }
    return total; // 0+1+4+9
}
print(laco()); // 14

// --- closure capturando variável mutável do laço externo ---
func laco_mutavel() -> Int {
    let mut base = 100;
    let mut soma = 0;
    for i in 0..3 {
        base = base + i;
        let snap = || {
            return base + i;
        };
        soma = soma + snap();
    }
    return soma; // (100+0)+(101+1)+(103+2) = 307
}
print(laco_mutavel()); // 307
