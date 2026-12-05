// Teste 80: RFC-051 §6 — caminho síncrono em laço quente.
// `fib` recursivo e laço aritmético devem produzir saída bit a bit idêntica
// nos modos normal e FLEX_FORCE_ASYNC=1 (e no Parity Gate interpretado vs
// compilado). Valores escolhidos para serem exatos e rápidos de verificar.

func fib(n: Int) -> Int {
    if n <= 1 {
        return n;
    }
    return fib(n - 1) + fib(n - 2);
}

print(fib(20));  // 6765
print(fib(27));  // 196418

// Laço aritmético com acumulador mutável e operação mista.
func soma_pesos() -> Int {
    let mut acc = 0;
    for i in 1..1000 {
        acc = acc + (i % 7) * 3 - (i % 3);
    }
    return acc;
}
print(soma_pesos());

// Laço aninhado raso — mesmo caminho síncrono, mais uma camada de escopo.
func grade() -> Int {
    let mut total = 0;
    for i in 0..10 {
        for j in 0..10 {
            total = total + i * j;
        }
    }
    return total; // soma i*j para i,j em 0..9 = 2025
}
print(grade());
