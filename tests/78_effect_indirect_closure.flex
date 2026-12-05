// Teste 78: RFC-051 §6.3 — closure passada como parâmetro e invocada por
// outra função (higher-order). Cobre `map`/`filter`/`for_each` de Array e os
// combinadores de `Result`/`Option` (RFC-049), todos com captura de escopo —
// o caso que a análise de efeito deve marcar como suspensivo de forma
// conservadora quando a closure chamar I/O.

func desconto(valores: [Int], pct: Int) -> Int {
    // `map` recebe closure que captura `pct` do escopo da função.
    let ajustados = valores.map(|v| {
        return v - (v * pct / 100);
    });
    // `for_each` recebe closure que captura `soma` mutável.
    let mut soma = 0;
    ajustados.for_each(|v| {
        soma = soma + v;
    });
    // `filter` recebe closure que captura `pct` novamente.
    let grandes = ajustados.filter(|v| {
        return v > pct;
    });
    return soma + grandes.len();
}

let precos = [100, 200, 50, 300];
print(desconto(precos, 10));

// --- combinadores de Result/Option invocando closures com captura ---
let taxa = 10;
let r: Result<Int, String> = Result.Ok(200);
print(r.map(|v| { return v + taxa; }).unwrap_or(-1)); // 210

let e: Result<Int, String> = Result.Err("falhou");
print(e.map(|v| { return v + taxa; }).unwrap_or(-1)); // -1

let alvo = 25;
let opt: Option<Int> = Option.Some(30);
print(opt.filter(|v| { return v > alvo; }).unwrap_or(0)); // 30
print(opt.and_then(|v| {
    if v > alvo {
        return Option.Some(v - alvo);
    }
    return Option.None;
}).unwrap_or(-1)); // 5

// --- closure que captura outra closure ---
func compor() -> Int {
    let fator = 4;
    let inner = |x: Int| {
        return x * fator;
    };
    let outer = |y: Int| {
        return inner(y) + 1;
    };
    return outer(10); // 41
}
print(compor());
