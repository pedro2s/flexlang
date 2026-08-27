# RFC-047 — Generics de Usuário (`struct`, `enum`, `func`, `impl`, `trait`)

> **Status:** IMPLEMENTADO · **Prioridade:** P0 — bloqueante · **Depende de:** nada
> **Toca:** `src/lexer.ts`, `src/parser.ts`, `src/ast.ts`, `src/checker.ts`, `src/interpreter.ts`, `src/transpiler.ts`
> **Bloqueia:** RFC-048 (traits genéricos), RFC-049 (combinadores tipados)

---

## 1. Motivação

A FlexLang tem generics — mas só para si mesma. `Result<T, E>`, `Option<T>`, `[T]` e `HashMap<K, V>` funcionam porque o checker os trata como casos especiais (`FlexType.genericArgs`). O desenvolvedor da aplicação não tem acesso ao mesmo mecanismo:

```
$ echo 'struct Box<T> { value: T }' > box.flex && flex run box.flex
error[E1001]: SyntaxError: Expected token LBRACE, got LT ('<')
```

O próprio código admite a limitação em `src/ast.ts:402`: *"Só os enums embutidos têm — o parser não aceita generics de usuário."*

O impacto não é estético. Toda abstração reutilizável de um backend real é genérica por natureza:

```flexlang
struct Page<T> { items: [T], total: Int, page: Int }       // paginação
trait Repository<T> { ... }                                 // porta hexagonal
struct Cached<T> { value: T, expires_at: Timestamp }        // cache tipado
func first<T>(items: [T]) -> Option<T> { ... }              // utilitário
```

Sem generics, cada uma dessas construções degrada para `Any` — e `Any` desliga exatamente a checagem estática que justifica a existência do type checker. A consequência é perversa: **quanto mais o desenvolvedor tenta abstrair, menos segurança de tipo ele tem.**

---

## 2. Não-objetivos

- **Inferência global (Hindley-Milner).** A inferência é local, no site de chamada, coerente com a decisão da RFC-002 e com Go/Kotlin. Anotação explícita resolve os casos que a inferência local não alcança.
- **Especialização/monomorfização no interpretador.** Ver §6.
- **Tipos associados (`type Item;` dentro de trait), HKT, variância.** Nenhum é necessário para as abstrações da §1; cada um multiplica a complexidade do checker.
- **Generics em métodos além dos do tipo** (`impl Box<T> { func map<U>(...) }`). Ver §7 — restrição herdada do alvo Go.

---

## 3. Sintaxe

### 3.1 Declaração

```flexlang
struct Page<T> {
    items: [T],
    total: Int,
}

enum Tree<T> {
    Leaf,
    Node(Tree<T>, T, Tree<T>),
}

func first<T>(items: [T]) -> Option<T> {
    if items.len() == 0 { return Option.None; }
    return Option.Some(items[0]);
}

impl<T> Page<T> {
    func is_empty(self) -> Bool { return self.total == 0; }
}

trait Repository<T> {
    func find_by_id(self, id: String) -> Result<Option<T>, RepoError>;
}
```

Parâmetros múltiplos e aninhados seguem a forma esperada: `struct Pair<A, B>`, `Result<Page<Account>, DbError>`.

### 3.2 Bounds (limites de trait)

```flexlang
func maior<T: Comparable>(a: T, b: T) -> T {
    if a > b { return a; }
    return b;
}

struct SortedList<T: Comparable> { items: [T] }
```

Sem bound, `T` é irrestrito: só pode ser movido, atribuído e passado adiante — nunca comparado, somado ou impresso. Essa restrição é deliberada e é o que dá sentido ao bound; a alternativa (permitir qualquer operação em `T` e falhar na instanciação) transformaria erro de definição em erro de uso, com mensagem apontando o lugar errado.

Bounds múltiplos usam `+`: `<T: Comparable + Serializable>`.

### 3.3 Inferência no site de chamada

```flexlang
let n = first([1, 2, 3]);          // T = Int, inferido
let s = first::<String>(nomes);    // anotação explícita, quando necessário
```

A sintaxe de instanciação explícita usa `::<>` (*turbofish*) porque `first<String>(x)` é genuinamente ambíguo com a comparação `first < String > (x)` — a mesma razão pela qual Rust adotou a forma. O lexer já produz `Lt`/`Gt` como operadores; distinguir sem marcador exigiria *backtracking* no parser.

> **Não implementado nesta entrega.** A inferência do §3.3 cobriu todos os casos exercitados (parâmetro direto, `[T]`, genérico aninhado), e reintroduzir `::` no lexer contraria uma decisão anterior da linguagem — o token foi removido deliberadamente em `refactor(lang): drop DoubleColon in favor of Dot syntax`. Reverter isso por uma sintaxe sem caso de uso demonstrado seria trocar uma decisão de design por uma hipótese. Fica pendente para quando aparecer um programa real em que a inferência não baste.

---

## 4. Ambiguidade `<` — a decisão de parsing

Em **posição de tipo** (após `:`, após `->`, dentro de `<...>`), `<` sempre inicia argumentos de tipo — `parseTypeAnnotation` já faz isso hoje (`src/parser.ts`) para `Result<Int, String>`.

Em **posição de expressão**, `<` é sempre o operador de comparação. Argumentos de tipo em expressão exigem `::<>` (§3.3). Com essa regra o parser continua LL(1), sem *lookahead* ilimitado nem *backtracking* — propriedade que vale preservar, porque é o que mantém as mensagens de erro do parser localizadas.

---

## 5. Representação Interna (Checker)

`FlexType` ganha um construtor para o parâmetro de tipo ainda não resolvido:

```ts
| { kind: "TypeParam"; name: string; bounds: string[] }
```

`Struct` e `Enum` já carregam `genericArgs`, então a estrutura existente absorve a instanciação sem mudança de forma. O trabalho novo do checker é a **substituição**: ao resolver `Page<Account>`, mapear `T → Account` e aplicar a substituição recursivamente nos campos, nas assinaturas de método do `impl` e nos bounds.

Esse mapa de substituição é exatamente o mecanismo que a RFC-002 §4.2 já previa para `Result<T, E>` — hoje implementado como caso especial. **Esta RFC generaliza aquele caso especial**, e `Result`/`Option` passam a ser enums genéricos comuns, declarados na stdlib como qualquer outro. Reduzir dois casos especiais a uma regra geral é o principal ganho de manutenção da release.

Verificação de bound: ao instanciar `T = Account` sob `T: Comparable`, o checker exige um `impl Comparable for Account` registrado — usando a mesma tabela de traits que a RFC-048 consulta para dispatch.

---

## 6. Estratégias de Execução (e por que elas diferem)

Interpretador e transpiler adotam estratégias **deliberadamente diferentes**, porque as restrições de cada alvo são diferentes:

**Interpretador — apagamento (*type erasure*).** O interpretador já opera sobre valores JavaScript dinâmicos; o tipo foi verificado estaticamente e não precisa existir em runtime. Custo zero, nenhuma mudança em `evaluateExpr`.

> **Ajuste durante a implementação — enums continuam com apagamento também no Go.**
> `struct`, `func`, `impl` e `trait` emitem generics nativos como especificado. **Enums não**: `Result`/`Option` são declarados uma única vez em Go (`type Result interface{ isResult(); unwrap() any }`, com `Field0 any` por variante) e servem a todas as instanciações, com asserção de tipo na extração. Torná-los genéricos exigiria instanciar `Result[T,E]` em cada uso — em toda assinatura de módulo nativo, em todo `?`, em toda variante — o que extrapola em muito esta RFC. A tentativa inicial de aplicar generics nativos indistintamente quebrou **24 casos do parity gate** com `undefined: T`. O `transpileType` passou a receber o modo (`"native"` para struct/func/impl, `"erase"` para enum), e a limitação está registrada no `architecture_overview`.

**Transpiler Go — generics nativos.** Go tem generics desde 1.18 (o CI usa 1.25), então o codegen emite generics reais em vez de `any`:

| FlexLang | Go emitido |
|---|---|
| `struct Page<T>` | `type Page[T any] struct { ... }` |
| `func first<T>(items: [T]) -> Option<T>` | `func first[T any](items []T) Option[T]` |
| `impl<T> Page<T> { func is_empty(self) }` | `func (p Page[T]) is_empty() bool` |
| `trait Repository<T>` | `type Repository[T any] interface { ... }` |
| `<T: Comparable>` | `[T Comparable]`, com `Comparable` emitido como *constraint interface* |

Emitir `any` com type assertions seria mais simples de escrever, mas anularia no modo de produção justamente a garantia que a RFC entrega no modo de desenvolvimento — e adicionaria boxing em caminho quente. O modo compilado é o que vai para produção; ele não pode ser o mais fraco dos dois.

---

## 7. Limitação Conhecida: métodos genéricos adicionais

Go **não permite** parâmetros de tipo próprios em métodos (só no tipo receptor) — restrição documentada da linguagem, não do nosso codegen. Portanto:

```flexlang
impl<T> Page<T> {
    func map<U>(self, f: func(T) -> U) -> Page<U> { ... }   // ERRO na v0.5
}
```

O checker rejeita explicitamente esse caso, com mensagem que aponta a alternativa (função livre `func map<T, U>(page: Page<T>, f: ...) -> Page<U>`), em vez de aceitar e falhar depois na compilação Go — que é exatamente o tipo de vazamento de alvo que o ADR-001 proíbe.

---

## 8. Plano de Testes

1. **Golden**: declaração e uso de `struct`/`enum`/`func`/`impl`/`trait` genéricos; aninhamento (`Result<Page<Account>, Error>`); turbofish.
2. **Parity Gate**: cada construção acima executada nos dois modos, comparando saída — incluindo enum genérico com payload, que exercita substituição dentro de variante.
3. **Negativos** (mensagem e span corretos):
   - operação não permitida por ausência de bound (`a > b` com `T` irrestrito);
   - instanciação com tipo que não satisfaz o bound;
   - aridade de tipo errada (`Page<Int, String>`);
   - método genérico adicional em `impl` (§7);
   - `first<String>(x)` sem turbofish → mensagem sugerindo `::<>`.
4. **Regressão**: `Result`/`Option`, reescritos como enums genéricos comuns, mantêm **todos** os goldens existentes byte a byte — é a prova de que a generalização não alterou semântica.

---

## 9. Critério de Aceite

- [x] `struct`, `enum`, `func`, `impl` e `trait` aceitam parâmetros de tipo, com aninhamento.
- [x] Bounds são verificados na instanciação (`E2041`) e a existência do trait, na declaração (`E2040`).
- [x] Inferência no site de chamada cobre os casos da §3.3 (parâmetro direto, `[T]`, genérico aninhado).
      Turbofish adiado — ver nota na §3.3.
- [x] Go emitido usa generics nativos para `struct`/`func`/`impl`/`trait`.
      Enums mantêm apagamento — ver nota na §6.
- [ ] `Result`/`Option` deixam de ser casos especiais do checker.
      → **não entregue nesta rodada**: a migração depende de os enums emitirem generics nativos
      em Go (nota da §6), que ficou fora do escopo. Os casos especiais continuam.
- [x] Método genérico adicional em `impl` não é aceito (Go não suporta parâmetro de tipo em método).

### Entregue além do especificado

A RFC pressupunha que campos de struct fossem verificados. **Não eram**: `let s: String = p.x` com `x: Int`
e `Point { x: "texto" }` com `x: Int` passavam sem erro. Sem isso, substituir `T` nos campos de `Page<T>`
não teria efeito observável nenhum — generics em struct seria decorativo. A checagem de campo (construção
e acesso, com substituição genérica) foi implementada junto, restrita a structs do usuário: as de módulos
nativos têm convenções próprias e checá-las mudaria o contrato de 25 módulos já publicados.

Três defeitos pré-existentes foram corrigidos por bloquearem o caso de uso da RFC — detalhes no walkthrough.

---

## 10. Alternativas Consideradas

- **Erasure também no Go** — descartada (§6): boxing e perda de tipo no modo de produção.
- **`first<String>(x)` sem turbofish** — descartada (§4): exige backtracking e degrada erro de sintaxe.
- **Inferência global** — descartada (§2): mensagens de erro pioram e a decisão contraria a RFC-002.
- **Adiar generics e resolver só `Repository` com `Any`** — descartada: `Any` na porta contamina todo adaptador e todo consumidor, e o custo de remover isso cresce com a base de código.
