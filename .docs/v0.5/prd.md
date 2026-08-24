# PRD — FlexLang v0.5.0 (Language Core Maturity & Performance)

> **Status:** Draft · **Dono:** Arquitetura FlexLang & Comitê de Engenharia · **Última revisão:** agosto/2026
> **Versão anterior:** [`.docs/v0.4/`](../v0.4/) — Cliente HTTP/mTLS, JWT, Redis, Circuit Breakers, Telemetria, Kafka e Idempotência.

---

## 1. Visão Executiva e Motivação Estratégica

Da v0.2 à v0.4 a FlexLang construiu uma biblioteca padrão de porte enterprise: **25 módulos nativos**, de `net/http` e `db/postgres` a `crypto/jwt`, `core/resilience`, `core/telemetry`, `mq/kafka` e `finance/idempotency`. O ecossistema distribuído do FlexBank prova que a linguagem sustenta microsserviços bancários reais.

Esta análise, porém, expõe um desequilíbrio estrutural: **a stdlib cresceu muito além do núcleo da linguagem que a sustenta**. Um desenvolvedor que hoje tenta escrever a camada de abstração da sua própria aplicação — um repositório reutilizável, uma porta de arquitetura hexagonal, um cache tipado — esbarra em limitações do compilador que nenhum módulo nativo resolve.

Três constatações, todas verificadas executando o compilador publicado, definem esta release:

1. **Não é possível escrever abstrações reutilizáveis com tipos.** `struct Box<T>` não parseia. Toda estrutura genérica de aplicação (repositório, paginação, fila, cache) degrada para `Any`, e com ela some a checagem estática que é a razão de ser da linguagem.
2. **O polimorfismo prometido não existe.** Um `trait` valida blocos `impl`, mas **não pode ser usado como tipo**: `func salvar(repo: Repositorio)` rejeita qualquer struct que implemente `Repositorio`. Sem isso, não há injeção de dependência, não há troca de implementação em teste, e a "Arquitetura Hexagonal (Ports and Adapters)" citada no README é inexequível — não se pode declarar uma *porta*.
3. **O ciclo de desenvolvimento é ~100× mais lento que JavaScript puro.** O modo compilado é excelente (Go), mas `flex run`, `flex test` e `flex run --watch` — tudo que um desenvolvedor toca o dia inteiro — passam pelo interpretador, que aloca uma `Promise` por nó da AST.

> **Tese da v0.5.0:** a v0.4 provou que a FlexLang sustenta backends distribuídos usando a *stdlib*. A v0.5.0 faz o **núcleo da linguagem alcançar a biblioteca**, para que a aplicação do usuário possa ter o mesmo nível de abstração e segurança de tipos que a stdlib já tem — e para que o ciclo de desenvolvimento deixe de ser o gargalo.

---

## 2. Diagnóstico de Lacunas Técnicas (Gap Analysis)

Análise executada contra o binário publicado (`dist/cli.js`, v0.4.0) e a base de código (`src/*.ts`). Toda linha abaixo tem evidência reproduzível.

| # | Lacuna Técnica | Impacto em Backend | Evidência (verificada) | Prioridade |
|---|---|---|---|---|
| **L1** | **Sem generics de usuário** | Nenhuma abstração reutilizável tipada: `Repository<T>`, `Page<T>`, `Cache<K,V>` são impossíveis; tudo vira `Any` e perde checagem. | `struct Box<T> { }` → `error[E1001]: Expected token LBRACE, got LT`. O próprio código admite: `src/ast.ts:402` — *"o parser não aceita generics de usuário"*. | **P0** |
| **L2** | **`trait` não é um tipo** | Sem dispatch dinâmico não há injeção de dependência nem mock em teste; portas/adaptadores (hexagonal) não são expressáveis. | `func describe(s: Shape)` com `Circle` que `impl Shape for Circle` → `error[E2013]: Argument 1 of function 'describe' must be Shape, got Circle`. | **P0** |
| **L3** | **`Result`/`Option` sem combinadores, e a tentativa vaza erro interno** | Todo tratamento de erro exige `match` completo; encadear operações fica verboso. Pior: a mensagem de erro é um bug de compilador. | `r.unwrap_or(0)` → `erro interno do compilador: TypeError: Cannot call a method on a non-object.` — viola a RFC-014, que proíbe erro interno para código de usuário. | **P0** |
| **L4** | **Interpretador ~100× mais lento que JS puro** | `flex run`, `flex test` e `--watch` são o ciclo de desenvolvimento inteiro; a lentidão penaliza cada iteração e cada execução de CI. | `fib(27)`: **2,31 s** interpretado · **0,023 s** Node puro · **0,002 s** binário Go. Causa: `evaluateStmt`/`evaluateExpr` são `async` (`src/interpreter.ts:174,400`), alocando uma `Promise` por nó; `Environment.get` (`interpreter.ts`) faz `has()`+`get()` e percorre a cadeia de pais a cada acesso. | **P0** |
| **L5** | **`match` sem `_` (wildcard) nem guards** | Enum de 20 variantes exige 20 braços mesmo para tratar uma; sem condição no braço, a lógica vaza para `if` aninhado dentro do bloco. | `_ { ... }` → `error[E1001]: Expected token DOT, got LBRACE`. | P1 |
| **L6** | **Sem encapsulamento de módulo (`pub`)** | Toda declaração top-level é pública; não há fronteira entre API e detalhe interno, e qualquer refatoração é potencialmente quebra de contrato. | RFC-006 §"exportação implícita"; `grep` por `isPublic`/`Pub` em `src/ast.ts` e `src/parser.ts` → 0 ocorrências. | P1 |
| **L7** | **`flex fmt` existe na extensão, não na CLI** | CI não consegue verificar formatação; quem não usa VSCode não formata. Formatação deixa de ser garantia do projeto e vira preferência de editor. | `editors/vscode/src/formatter/formatter.ts` existe; `src/cli.ts` expõe apenas `init`, `run`, `build`, `test`. | P2 |

### 2.1 Nota sobre a lacuna L4 (performance)

Os números foram medidos na mesma máquina, mesmo algoritmo (`fib(27)`, ~600k chamadas):

| Execução | Tempo | Relativo |
|---|---|---|
| `flex build` → binário Go | **0,002 s** | 1× (referência) |
| Node.js puro (mesmo algoritmo em JS) | 0,023 s | 11× |
| `flex run` (interpretado) | **2,31 s** | **~1.150×** |

O modo compilado cumpre plenamente a promessa de performance — o problema é exclusivamente o interpretador, e ele não é um detalhe: é onde vive o *feedback loop*. Um `flex test` de suíte grande e um `--watch` responsivo dependem diretamente disso.

A causa é estrutural e conhecida na literatura de interpretadores: (a) **assincronia universal** — tornar `evaluateExpr` `async` obriga o motor a alocar uma `Promise` e agendar um microtask para *cada nó avaliado*, mesmo em código 100% síncrono; (b) **resolução dinâmica de escopo** — cada leitura de variável faz `Map.has()` seguido de `Map.get()` e sobe a cadeia de ambientes por referência de nome, em vez de resolver o endereço da variável uma vez, em tempo de compilação.

---

## 3. Objetivo da Versão v0.5.0

> Elevar o **núcleo da linguagem** ao mesmo patamar da stdlib: generics de usuário, traits como tipos de primeira classe (polimorfismo real), `Result`/`Option` com API funcional, `match` completo e encapsulamento de módulo — e tornar o ciclo de desenvolvimento uma ordem de grandeza mais rápido, mantendo 100% do Parity Gate.

### 3.1 Caso de Uso de Referência: *FlexBank Ports & Adapters*

O projeto de homologação (`examples/11_flexbank_hexagonal`) reescreve o núcleo do FlexBank em **arquitetura hexagonal real** — algo hoje impossível de expressar:

```flexlang
// PORTA (domínio) — hoje inexprimível: trait não é tipo, e não há generics
pub trait Repository<T> {
    func find_by_id(self, id: String) -> Result<Option<T>, RepoError>;
    func save(self, entity: T) -> Result<T, RepoError>;
}

pub struct Account { id: String, balance: Decimal }

// ADAPTADOR de produção
struct PostgresAccountRepo { pool: Pool }
impl Repository<Account> for PostgresAccountRepo {
    func find_by_id(self, id: String) -> Result<Option<Account>, RepoError> { /* ... */ }
    func save(self, entity: Account) -> Result<Account, RepoError> { /* ... */ }
}

// ADAPTADOR de teste — a mesma porta, sem banco
struct InMemoryAccountRepo { data: HashMap<String, Account> }
impl Repository<Account> for InMemoryAccountRepo { /* ... */ }

// SERVIÇO de domínio: depende da PORTA, nunca do adaptador
struct TransferService { repo: Repository<Account> }   // trait como tipo (L2)

impl TransferService {
    func transfer(self, from: String, to: String, amount: Decimal) -> Result<Receipt, DomainError> {
        // combinadores em vez de match aninhado (L3)
        let origem = self.repo.find_by_id(from)?.ok_or(DomainError.NotFound(from))?;

        match origem.status {
            Status.Blocked { return Result.Err(DomainError.Blocked(from)); },
            _ { }                                       // wildcard (L5)
        }
        // ...
    }
}
```

Este exemplo é a medida da release: **cada linha dele depende de uma lacuna da §2**. Se ele compila, roda idêntico nos dois modos e o mesmo serviço de domínio é testado com o adaptador em memória sem tocar em Postgres, a v0.5.0 atingiu seu objetivo.

---

## 4. Escopo (Definition of Done)

### Eixo 1 — Núcleo de Tipos e Abstração

| # | Entrega | RFC | Prioridade |
|---|---|---|---|
| 1 | Generics de usuário em `struct`, `enum`, `func`, `impl` e `trait`, com *bounds* | [RFC-047](rfcs/rfc-047-user-generics.md) | **P0** |
| 2 | `trait` como tipo (dispatch dinâmico) e parâmetros genéricos limitados por trait | [RFC-048](rfcs/rfc-048-traits-as-types.md) | **P0** |
| 3 | API funcional de `Result`/`Option` (`map`, `and_then`, `unwrap_or`, `ok_or`, …) | [RFC-049](rfcs/rfc-049-result-option-combinators.md) | **P0** |
| 4 | `match` com `_`, guards `if`, e `match` como expressão | [RFC-050](rfcs/rfc-050-pattern-matching-completeness.md) | P1 |

### Eixo 2 — Performance do Ciclo de Desenvolvimento

| # | Entrega | RFC | Prioridade |
|---|---|---|---|
| 5 | Interpretador síncrono por padrão + resolução estática de escopo (slots) | [RFC-051](rfcs/rfc-051-interpreter-performance.md) | **P0** |
| 6 | Suíte de benchmarks e orçamento de performance como *gate* de CI | [RFC-052](rfcs/rfc-052-benchmark-and-perf-budget.md) | P1 |

### Eixo 3 — Escala de Código

| # | Entrega | RFC | Prioridade |
|---|---|---|---|
| 7 | Visibilidade de módulo (`pub`), com privado por padrão | [RFC-053](rfcs/rfc-053-module-visibility.md) | P1 |
| 8 | `flex fmt` e `flex check` na CLI, reaproveitando o formatter da extensão | [RFC-054](rfcs/rfc-054-cli-fmt-and-check.md) | P2 |

**P0 é bloqueante para a release.** P1 sai se o prazo apertar, sem invalidar o resto. P2 é oportunístico.

---

## 5. Fora de Escopo (decidido, não esquecido)

- **Gerenciador de pacotes (`flex mod` / `flex add`).** É a evolução natural do ecossistema e continua sendo o maior item do backlog — mas **precisa vir depois desta release, não antes**. Um registro público de bibliotecas congela APIs: pacotes publicados hoje seriam escritos sem generics (L1), sem traits como tipo (L2) e sem `pub` (L6), ou seja, exporiam `Any` nas assinaturas e todo o seu interior como API pública. Essas decisões viram compatibilidade permanente no dia em que a primeira dependência de terceiro existir. Publicar o gerenciador antes de o sistema de tipos poder expressar abstrações reutilizáveis seria fixar a pior versão possível do ecossistema. **Alvo: v0.6.0.**
- **Monomorfização de generics.** A RFC-047 adota apagamento de tipos (*type erasure*) com representação uniforme; especialização por tipo concreto é otimização de codegen, mensurável só depois da suíte de benchmarks (RFC-052) existir.
- **Compilação incremental / cache de build.** Depende de fronteiras de módulo estáveis, que a RFC-053 introduz. Candidato natural à v0.6.
- **LSP como binário da CLI (`flex lsp`).** O servidor existe em `editors/vscode/src/server`; extraí-lo para a CLI serve outros editores, mas não desbloqueia nenhuma das lacunas da §2.
- **`Int64`/`UInt`/`Decimal` como primitivo, notação científica.** Inalterados desde a v0.2; `math/decimal` (RFC-025) já cobre o caso financeiro.

---

## 6. Requisitos Não-Funcionais

- **Parity Gate inviolável (ADR-001).** Generics, traits dinâmicos e `match` com guards precisam produzir resultado idêntico em Node e Go. Traits como tipo mapeiam para `interface` do Go, mas a semântica de despacho precisa ser verificada, não presumida.
- **Zero regressão de performance no modo compilado.** Nenhuma mudança do Eixo 1 pode degradar o binário Go; a RFC-052 mede os dois modos.
- **Compatibilidade retroativa dentro da v0.x.** `pub` (RFC-053) inverte o padrão de visibilidade e **é breaking** — permitido pela política de `0.x` do [`release_plan`](../v0.1/release_plan.md) §1, mitigado por migração automática (RFC-053 §5).
- **Nenhum erro de compilador vazando como erro interno.** A L3 revelou que a fronteira da RFC-014 tem furos; cada RFC desta release valida que seus caminhos de erro produzem diagnóstico formatado.

---

## 7. Métricas de Sucesso

1. O caso de uso da §3.1 compila, roda idêntico nos dois modos, e o `TransferService` é testado com adaptador em memória **sem nenhuma dependência de Postgres**.
2. `fib(27)` interpretado executa em **≤ 250 ms** — ganho mínimo de **10×** sobre os 2,31 s atuais (RFC-051/052).
3. `flex test` da suíte completa do repositório fica **≥ 3× mais rápido**.
4. Parity Gate 100% verde, incluindo a bateria nova de generics, dispatch dinâmico e pattern matching.
5. Nenhuma chamada de método inexistente em tipo embutido produz "erro interno do compilador".
