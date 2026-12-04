// Teste 62: o fallback de `unwrap_or` precisa ter o tipo do payload.
let valor: Option<Int> = Option.Some(1);
let padrao: String = valor.unwrap_or("x");
print(padrao);
