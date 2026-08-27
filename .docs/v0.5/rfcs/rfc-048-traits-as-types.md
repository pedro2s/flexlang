# RFC-048 — `trait` como Tipo: Polimorfismo e Injeção de Dependência

> **Status:** IMPLEMENTADO · **Prioridade:** P0 — bloqueante · **Depende de:** RFC-047 (traits genéricos)
> **Toca:** `src/checker.ts`, `src/interpreter.ts`, `src/transpiler.ts`

---

## 1. Motivação

O README da FlexLang promete *"Polimorfismo e Traits — interfaces estritas e validação estática de implementação"* e, desde a v0.1, cita **Arquitetura Hexagonal (Ports and Adapters)** como objetivo de design. Nenhuma das duas coisas é hoje exequível:

```flexlang
trait Shape { func area() -> Float; }
struct Circle { r: Float }
impl Shape for Circle { func area(self) -> Float { return 3.14 * self.r * self.r; } }

func describe(s: Shape) -> Float { return s.area(); }
print(describe(Circle { r: 2.0 }));
```

```
error[E2013]: Argument 1 of function 'describe' must be Shape, got Circle
```

O `trait` existe apenas como **validador de blocos `impl`** — ele confere se a struct implementou os métodos e depois desaparece. Não é um tipo: não pode ser anotação de parâmetro, de campo, de retorno, nem elemento de array.

As consequências são estruturais, não cosméticas:

1. **Não existe injeção de dependência.** Um serviço não pode declarar `repo: Repository`; precisa declarar `repo: PostgresAccountRepo`, acoplando o domínio ao adaptador.
2. **Não existe *mock* em teste.** Testar regra de negócio exige subir Postgres, porque não há como substituir a implementação.
3. **A "porta" da arquitetura hexagonal é inexprimível.** Uma porta *é* um tipo abstrato usado como dependência — exatamente o que falta.

Este é, junto com generics, o item que mais separa a FlexLang de "linguagem para backends altamente funcionais".

---

## 2. Não-objetivos

- **Herança de trait / supertraits** (`trait A: B`). Útil, mas não bloqueia nenhum caso da §1.
- **Métodos default em trait.** Reduzem repetição em adaptadores; ficam para a v0.6, sem impacto no modelo de tipos desta RFC.
- **Downcasting** (`shape as Circle`). Recuperar o tipo concreto reintroduz `instanceof` e enfraquece a abstração; se surgir a necessidade real, `enum` já é a ferramenta correta.
- **Objeto-trait em `HashMap` como chave.** Exige igualdade estrutural sobre tipo abstrato.

---

## 3. Design

### 3.1 Duas formas de polimorfismo, escolhidas explicitamente

A FlexLang passa a oferecer as duas, com sintaxe distinta — porque têm custos de execução distintos e esconder isso seria enganoso:

**Estático (monomórfico), via bound genérico — sem custo em runtime:**

```flexlang
func describe<S: Shape>(s: S) -> Float { return s.area(); }
```

**Dinâmico (*trait object*), via `dyn` — uma indireção, permite heterogeneidade:**

```flexlang
func describe(s: dyn Shape) -> Float { return s.area(); }

let formas: [dyn Shape] = [Circle { r: 1.0 }, Square { side: 2.0 }];  // tipos diferentes, mesmo array
```

A palavra-chave `dyn` é obrigatória para o objeto-trait. O motivo é o mesmo que levou o Rust a torná-la obrigatória: sem marcador, `s: Shape` parece um tipo concreto e o leitor não distingue "qualquer coisa que implemente Shape, resolvido em compilação" de "ponteiro para uma implementação, resolvido em runtime". Em uma linguagem que se define por semântica explícita, essa diferença não deve ficar implícita.

### 3.2 Onde `dyn Trait` pode aparecer

Parâmetro, retorno, campo de struct, elemento de coleção e variável:

```flexlang
struct TransferService { repo: dyn Repository<Account> }   // campo — a injeção de dependência

func build_repo(env: String) -> dyn Repository<Account> {   // retorno — a fábrica
    if env == "test" { return InMemoryAccountRepo.new(); }
    return PostgresAccountRepo.new(pool);
}
```

### 3.3 Regras de coerção

Uma struct concreta é aceita onde `dyn Trait` é esperado **se e somente se** existir `impl Trait for Struct` visível. A conversão é implícita na passagem (não há sintaxe de *cast*), verificada estaticamente pelo checker contra a mesma tabela de traits que a RFC-047 usa para bounds.

`dyn Trait` **não** é aceito onde a struct concreta é esperada — a direção inversa perderia informação e exigiria downcast (§2).

### 3.4 Segurança de objeto (*object safety*)

Nem todo trait pode virar objeto-trait. Um trait é *object safe* se **nenhum** de seus métodos:
- tem parâmetro de tipo próprio (limitação também presente no Go — RFC-047 §7);
- recebe ou devolve `Self` por valor (o tamanho não é conhecido atrás da indireção).

Traits que violam a regra continuam utilizáveis como **bound genérico** (§3.1, forma estática). O checker rejeita apenas o uso como `dyn`, com mensagem explicando qual método impede e apontando a alternativa genérica — a mesma disciplina da RFC-047 §7: falhar no checker da FlexLang, nunca no `go build`.

---

## 4. Execução

**Interpretador.** Não requer nada novo: valores já carregam `__structName` e o despacho de método já resolve por nome no `impl` correspondente (`src/interpreter.ts`, caso `CallExpr` sobre `MemberExpr`). Um `dyn Shape` é, em runtime, o mesmo valor de sempre. O trabalho é do checker.

**Transpiler Go.** Mapeamento direto e idiomático:

| FlexLang | Go emitido |
|---|---|
| `trait Shape { func area() -> Float; }` | `type Shape interface { area() float64 }` |
| `dyn Shape` | `Shape` (interface do Go — já é referência) |
| `func describe<S: Shape>(s: S)` | `func describe[S Shape](s S)` (monomórfico) |
| `impl Shape for Circle` | métodos com receptor `Circle`, satisfação implícita |

Há um detalhe de correção que o transpiler precisa acertar: Go satisfaz interfaces **estruturalmente** (não há declaração `implements`), enquanto a FlexLang é **nominal** — exige `impl Shape for Circle` explícito. Uma struct Go que por coincidência tenha um método `area() float64` satisfaria a interface no modo compilado sem satisfazê-la no interpretado. Na prática isso não diverge, porque o checker já rejeitou o programa antes do codegen: o modo compilado nunca vê um programa que o modo interpretado recusaria. A nominalidade é preservada pelo checker, não pelo Go — e é assim que deve ser.

Segundo detalhe: métodos com receptor por ponteiro vs. por valor. Traits cujos métodos mutam (`mut self`) precisam de receptor `*Struct` para que a satisfação de interface funcione com mutação — o mesmo cuidado que `Response` já exige via `goPointer` (`src/modules/types.ts`).

---

## 5. Impacto no Caso de Uso de Referência

Com esta RFC e a RFC-047, o `TransferService` do PRD §3.1 passa a ser expressável — e o teste de domínio deixa de precisar de banco:

```flexlang
// produção
let service = TransferService { repo: PostgresAccountRepo.new(pool) };
// teste — mesma porta, adaptador em memória, zero I/O
let service = TransferService { repo: InMemoryAccountRepo.new() };
```

Esse par de linhas é o critério de aceite mais importante da release inteira.

---

## 6. Plano de Testes

1. **Golden**: `dyn Trait` como parâmetro, retorno, campo e elemento de array; coerção implícita de struct para `dyn`; forma estática `<S: Shape>`.
2. **Parity Gate**: array heterogêneo de `dyn Shape` iterado, chamando o método de cada elemento — o teste que prova que o despacho dinâmico coincide entre a resolução por `__structName` (Node) e a *itable* do Go.
3. **Negativos**:
   - struct sem `impl` do trait passada onde `dyn Trait` é esperado;
   - `dyn Trait` passado onde a struct concreta é esperada;
   - trait não *object safe* usado como `dyn` (mensagem cita o método culpado e sugere a forma genérica);
   - `s: Shape` sem `dyn` → mensagem exigindo `dyn Shape` ou `<S: Shape>`, com explicação da diferença.
4. **Mutação**: trait com método `mut self` implementado e chamado através de `dyn`, verificando que a mutação é observável nos dois modos (é o caso que o receptor por ponteiro do §4 protege).
5. **Homologação**: o cenário da §5 rodando nos dois adaptadores, com a suíte de domínio passando sem Postgres.

---

## 7. Critério de Aceite

- [x] `dyn Trait` é aceito em parâmetro, retorno, campo, coleção e variável.
- [x] Coerção implícita de struct para `dyn Trait` com `impl` visível; rejeitada sem `impl` (`E2013`).
- [x] Forma estática `<S: Trait>` disponível e sem custo de indireção — **já entregue pela RFC-047** (bounds).
- [x] Traits não *object safe* rejeitados como `dyn`, com mensagem acionável (`E2045`).
- [x] Despacho dinâmico idêntico nos dois modos, inclusive com mutação (`mut self` via `dyn`).
- [x] `TransferService` do PRD §3.1 rodando nos dois modos, trocando adaptador Postgres por em-memória
      sem tocar no domínio (`tests/58_dyn_traits.flex`).

### Diagnósticos introduzidos

| Código | Situação |
|---|---|
| `E2044` | `dyn X` onde `X` não é trait |
| `E2045` | trait não *object safe* usado como `dyn` |
| `E2046` | nome de trait usado como tipo sem `dyn` — sugere `dyn T` ou `<T: Trait>` |
| `E2047` | método inexistente no trait, chamado sobre `dyn` |

### Ajustes que a implementação exigiu

1. **Método sobre `dyn` precisava resolver pela assinatura do trait.** Sem isso o retorno saía como `Any`, o que além de desligar a checagem a jusante fazia o transpiler perder a informação de que o valor era struct do usuário — e o Go gerado acessava `conta.balance` em vez de `conta.Balance`.
2. **Array heterogêneo exigiu tipagem contextual.** `let formas: [dyn Shape] = [Circle{...}, Square{...}]` falhava com "Array elements must be of the same type": o array assumia o tipo do primeiro elemento. Agora, havendo tipo esperado, cada elemento é checado contra ele e o array assume esse tipo.
3. **Trait genérico precisa ser instanciado em Go.** `dyn Repository<Account>` → `Repository[Account]`; sem isso, `cannot use generic type Repository[T any] without instantiation`.

**Nota sobre object safety:** a regra de "método com parâmetro de tipo próprio" não é alcançável hoje — o parser não aceita parâmetros de tipo em método de trait. A verificação implementada cobre `Self` por valor, que é a condição que de fato pode ocorrer.

---

## 8. Alternativas Consideradas

- **`s: Shape` sem `dyn`** — descartada (§3.1): esconde do leitor a diferença entre despacho estático e dinâmico, e a linguagem é explícita por princípio.
- **Só despacho estático (bounds), sem objeto-trait** — descartada: impede coleção heterogênea e campo de struct polimórfico, que é justamente a injeção de dependência da §5.
- **Confiar na satisfação estrutural do Go** — descartada (§4): tornaria a semântica de conformidade diferente entre os dois modos, violando o ADR-001.
- **`Box<dyn Trait>` explícito, estilo Rust** — descartada: a indireção já é implícita na interface do Go e o GC da FlexLang torna a alocação transparente; expor `Box` seria custo cognitivo sem contrapartida.
