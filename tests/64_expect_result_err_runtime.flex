// Teste 64: `expect` em Result.Err aborta com a mensagem de contexto + payload (RFC-049).
// parity: runtime-error ambos os modos devem abortar com a mesma mensagem
let r: Result<Int, String> = Result.Err("falhou");
print(r.expect("contexto"));
