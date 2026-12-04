# RFC-049 — Combinadores de `Result` e `Option` (API Funcional)

> **Status:** IMPLEMENTADO · **Prioridade:** P0 — bloqueante · **Depende de:** RFC-047 (generics), RFC-021 (closures)
> **Toca:** `src/stdlib.ts`, `src/checker.ts`, `src/interpreter.ts`, `src/transpiler.ts`
> **Corrige:** vazamento de erro interno do compilador (viola RFC-014)

---

## 1. Motivação

### 1.1 A API funcional não existe

`Result<T, E>` e `Option<T>` são os tipos centrais de tratamento de erro da linguagem desde a RFC-002, mas expõem exatamente **duas** operações: `match` e o operador `?`. Não há `map`, `and_then`, `unwrap_or`, `ok_or` — nada. Consequência: transformar um valor dentro de um `Result` exige desestruturar e reconstruir.

```flexlang
// hoje — 6 linhas para aplicar uma função a um valor de sucesso
let nome_maiusculo = match buscar_usuario(id) {
    Result.Ok(u) { Result.Ok(u.nome.to_upper()) },
    Result.Err(e) { Result.Err(e) }
};

// com esta RFC
let nome_maiusculo = buscar_usuario(id).map(|u| { u.nome.to_upper() });
```

Em uma linguagem que se apresenta como alternativa a exceções, o custo ergonômico de cada tratamento de erro é o que decide se o desenvolvedor adota o modelo ou o contorna. A ausência de combinadores empurra para o `?` indiscriminado (que propaga tudo) ou para `match` aninhado.

### 1.2 E a tentativa produz um erro interno do compilador

Este é o defeito mais grave desta RFC:

```
$ echo 'let r: Result<Int,String> = Result.Ok(2); print(r.unwrap_or(0));' > p.flex
$ flex run p.flex
erro interno do compilador: TypeError: Cannot call a method on a non-object.
```

Chamar um método inexistente em um tipo embutido **não** produz um erro de tipo com span — produz o diagnóstico de "bug do compilador" que a RFC-014 §3.5 reservou para falhas internas. Além de não ajudar, ensina o usuário a ignorar uma mensagem que deveria ser rara e séria.

O defeito é maior que `Result`: qualquer método desconhecido em valor de enum segue o mesmo caminho. A correção (§5) vale para todos.

---

## 2. Não-objetivos

- **`Iterator` / lazy sequences.** Encadeamento preguiçoso sobre coleções é outra RFC; aqui o escopo é `Result`/`Option`.
- **`try`/`catch` como fluxo alternativo.** `catch` já existe (RFC-029) e continua como está.
- **Combinadores assíncronos.** Não há `async` na superfície da linguagem; `scope`/`spawn` cobrem concorrência.

---

## 3. Superfície da API

Todos os métodos abaixo são declarados na stdlib como métodos de enum genérico — possíveis apenas depois da RFC-047, que os torna expressáveis sem caso especial no checker.

### 3.1 `Option<T>`

| Método | Assinatura | Semântica |
|---|---|---|
| `is_some` / `is_none` | `-> Bool` | consulta |
| `map` | `<U>(func(T) -> U) -> Option<U>` | transforma `Some`, preserva `None` |
| `and_then` | `<U>(func(T) -> Option<U>) -> Option<U>` | encadeia operação que pode falhar (*flatMap*) |
| `filter` | `(func(T) -> Bool) -> Option<T>` | `Some` que não satisfaz vira `None` |
| `unwrap_or` | `(T) -> T` | valor ou padrão |
| `unwrap_or_else` | `(func() -> T) -> T` | padrão preguiçoso (evita computar quando há valor) |
| `ok_or` | `<E>(E) -> Result<T, E>` | converte ausência em erro — a ponte `Option → Result` |
| `expect` | `(String) -> T` | valor ou aborta com a mensagem dada |

### 3.2 `Result<T, E>`

| Método | Assinatura | Semântica |
|---|---|---|
| `is_ok` / `is_err` | `-> Bool` | consulta |
| `map` | `<U>(func(T) -> U) -> Result<U, E>` | transforma o sucesso |
| `map_err` | `<F>(func(E) -> F) -> Result<T, F>` | traduz o erro — essencial para converter erro de infra em erro de domínio |
| `and_then` | `<U>(func(T) -> Result<U, E>) -> Result<U, E>` | encadeia |
| `unwrap_or` / `unwrap_or_else` | `(T) -> T` / `(func(E) -> T) -> T` | valor ou padrão |
| `ok` | `-> Option<T>` | descarta o erro |
| `expect` | `(String) -> T` | valor ou aborta com a mensagem dada |

### 3.3 Exemplo integrado (o padrão que a release quer viabilizar)

```flexlang
func obter_saldo(id: String) -> Result<Decimal, DomainError> {
    return repo.find_by_id(id)                        // Result<Option<Account>, RepoError>
        .map_err(|e| { DomainError.Infra(e) })        // traduz erro de infra p/ domínio
        ?                                              // propaga se falhou
        .ok_or(DomainError.NotFound(id))?             // Option -> Result, propaga
        .balance;
}
```

### 3.4 `expect` e a ausência de `unwrap`

`expect(msg)` existe; **`unwrap()` sem mensagem não**. `unwrap()` é a forma mais fácil de escrever um `panic` sem contexto, e é responsável por boa parte dos incidentes de produção em linguagens que a oferecem. Exigir a mensagem custa poucos caracteres e converte um crash anônimo em um crash que explica a premissa violada. Quem quiser o valor sem abortar tem `unwrap_or`, `unwrap_or_else` e `match`.

---

## 4. Semântica de Avaliação

Os combinadores são **estritos** (não preguiçosos): `map` executa a closure imediatamente quando há valor. As variantes `_or_else` existem justamente para os casos em que o padrão é caro de computar — e essa é a única diferença entre `unwrap_or` e `unwrap_or_else`.

Nenhum combinador captura panics da closure: se a função passada a `map` aborta, a abortagem propaga. Silenciar erro dentro de combinador transformaria `map` em um `try/catch` implícito, escondendo falha exatamente onde a linguagem se propôs a torná-la explícita.

---

## 5. Correção do Vazamento de Erro Interno (§1.2)

A causa está no despacho de método do interpretador (`src/interpreter.ts`, `CallExpr` sobre `MemberExpr`): valores de enum não são `Map` nem objeto nativo, então a chamada cai no ramo genérico e lança `Error` cru, que a CLI classifica como bug interno.

A correção tem duas partes, e **a segunda é a que importa a longo prazo**:

1. **Checker (estático):** método desconhecido em `Result`/`Option`/enum de usuário vira `FlexError` com código `E2xxx`, span do método e sugestão por proximidade quando houver (`unwrap` → *"não existe; use `expect(msg)` ou `unwrap_or(v)`"*).
2. **Interpretador (defesa em profundidade):** o ramo genérico deixa de lançar `Error` e passa a lançar `FlexError`. Mesmo que um caminho escape do checker, o usuário recebe diagnóstico, não um "bug do compilador".

Um teste de regressão dedicado garante que nenhuma chamada de método inexistente — em qualquer tipo embutido — reapareça como erro interno (PRD §7, métrica 5).

---

## 6. Execução

**Interpretador.** Os combinadores são funções nativas sobre a representação de variante já existente (`{ kind: "EnumVariant", enumName, variantName, payload }`), reaproveitando `callFunction` para invocar a closure — o mesmo mecanismo que `server.route` já usa com handlers.

**Transpiler Go.** Como Go não permite parâmetro de tipo em método (RFC-047 §7), `map`/`and_then` **não podem** ser emitidos como métodos genéricos de `Result[T,E]`. O codegen os emite como **funções livres genéricas** e reescreve a chamada:

```
r.map(f)   →   Result_map(r, f)      // func Result_map[T, U, E any](r Result[T,E], f func(T) U) Result[U,E]
```

Combinadores que não introduzem tipo novo (`unwrap_or`, `is_ok`, `expect`) continuam métodos normais. Essa assimetria fica **inteiramente dentro do transpiler**: na superfície da linguagem tudo é método, nos dois modos.

---

## 7. Plano de Testes

1. **Golden**: cada combinador das tabelas §3.1/§3.2, em `Some`/`None` e `Ok`/`Err`.
2. **Parity Gate**: encadeamento do §3.3 completo — é o caso que exercita `map_err`, `?`, `ok_or` e acesso a campo em sequência.
3. **Semântica de avaliação**: `unwrap_or_else` **não** executa a closure quando há valor (verificado por efeito colateral observável); `unwrap_or` executa a expressão do argumento normalmente.
4. **Negativos**:
   - `r.unwrap_or("texto")` com `Result<Int, _>` → erro de tipo com span (não erro interno);
   - `r.unwrap()` → mensagem citando `expect`/`unwrap_or`;
   - método inexistente em enum de usuário → `FlexError`, nunca "erro interno do compilador".
5. **Regressão de diagnóstico**: varredura automatizada garantindo que nenhuma saída de erro da suíte contenha a string "erro interno do compilador".

---

## 8. Critério de Aceite

- [x] Todos os combinadores das §3.1/§3.2 disponíveis e com paridade Node/Go.
- [x] `unwrap()` não existe; `expect(msg)` exige mensagem.
- [x] Método inexistente em tipo embutido produz diagnóstico com span, jamais erro interno.
- [x] `_or_else` é preguiçoso; demais combinadores são estritos.
- [x] Encadeamento do §3.3 compila e roda idêntico nos dois modos.

---

## 9. Alternativas Consideradas

- **Oferecer `unwrap()`** — descartada (§3.4): crash sem contexto, com o menor atrito possível de digitar.
- **Combinadores preguiçosos por padrão** — descartada (§4): exigiria representar computação suspensa e divergiria da avaliação estrita do resto da linguagem.
- **Só corrigir o erro interno, sem adicionar a API** — descartada: resolveria o sintoma (§1.2) e deixaria a causa (§1.1), que é a razão de o usuário chamar `unwrap_or` esperando que exista.
- **Combinadores como funções livres na superfície** (`map(r, f)`) — descartada: quebra o encadeamento, que é o principal ganho ergonômico; a forma livre fica restrita ao codegen (§6).
