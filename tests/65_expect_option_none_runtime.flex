// Teste 65: `expect` em Option.None aborta com a mensagem informada (RFC-049).
// parity: runtime-error ambos os modos devem abortar com a mesma mensagem
let o: Option<Int> = Option.None;
print(o.expect("ausente"));
