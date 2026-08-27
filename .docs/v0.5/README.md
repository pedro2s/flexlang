# FlexLang v0.5.0 — Maturidade do Núcleo da Linguagem & Performance

Conjunto completo de especificações da **quinta release pública da FlexLang**. A v0.4.0 escalou a linguagem para ecossistemas distribuídos com 25 módulos nativos (HTTP/mTLS, JWT, Redis, Kafka, telemetria, resiliência). A **v0.5.0 faz o núcleo da linguagem alcançar a biblioteca**: generics de usuário, traits como tipos de primeira classe, `Result`/`Option` com API funcional, `match` completo, encapsulamento de módulo — e um ciclo de desenvolvimento uma ordem de grandeza mais rápido.

---

## 📚 Documentos Centrais

- **[`prd.md`](prd.md)** — **Comece aqui**: diagnóstico com evidência de execução, caso de uso de referência (*FlexBank Ports & Adapters*), escopo e o que ficou deliberadamente de fora.
- **[`architecture_overview.md`](architecture_overview.md)** — Onde a release mexe no pipeline do compilador, o passe novo (Resolver), a bifurcação sync/async e as limitações que ela introduz.
- **[`test_plan.md`](test_plan.md)** — Estratégia por camada, testes críticos por RFC e critérios de aceitação.
- **[`release_plan.md`](release_plan.md)** — Milestones por dependência técnica, matriz de riscos e Definition of Done.
- **[`rfcs/`](rfcs/)** — Especificações detalhadas (047–054).

---

## 🔍 O Diagnóstico

Três constatações, **todas verificadas executando o compilador publicado** (v0.4.0), definem esta release:

| # | Constatação | Evidência |
|---|---|---|
| 1 | **Não é possível escrever abstrações reutilizáveis com tipos** | `struct Box<T>` → `error[E1001]: Expected token LBRACE, got LT`. O código admite em `src/ast.ts:402`. |
| 2 | **O polimorfismo prometido não existe** | `func describe(s: Shape)` rejeita `Circle` que implementa `Shape` → `error[E2013]`. Sem isso não há injeção de dependência, nem mock em teste, nem arquitetura hexagonal. |
| 3 | **O ciclo de desenvolvimento é ~100× mais lento que JavaScript puro** | `fib(27)`: **2,31 s** interpretado · 0,023 s Node puro · 0,002 s binário Go. Causa: `evaluateExpr`/`evaluateStmt` são `async`, alocando uma `Promise` por nó da AST. |

Um quarto achado, menor mas sintomático: `r.unwrap_or(0)` responde **"erro interno do compilador"** — a mensagem que a RFC-014 reservou para bugs do compilador, exibida para um erro comum de usuário.

> **Tese:** a v0.4 provou que a FlexLang sustenta backends distribuídos usando a *stdlib*. A v0.5.0 faz o núcleo alcançar a biblioteca, para que a aplicação do usuário tenha o mesmo nível de abstração e segurança de tipos que a stdlib já tem.

---

## 📑 Índice de RFCs (047 a 054)

### Eixo 1 — Núcleo de Tipos e Abstração

| RFC | Título | Prioridade | Descrição |
|---|---|---|---|
| [RFC-047](rfcs/rfc-047-user-generics.md) | **Generics de Usuário** | **P0** | `struct`/`enum`/`func`/`impl`/`trait` com parâmetros de tipo e bounds; Go generics nativos no codegen |
| [RFC-048](rfcs/rfc-048-traits-as-types.md) | **`trait` como Tipo** | **P0** | `dyn Trait` (dispatch dinâmico) e `<S: Trait>` (estático): injeção de dependência e mock em teste |
| [RFC-049](rfcs/rfc-049-result-option-combinators.md) | **Combinadores `Result`/`Option`** | **P0** | `map`, `and_then`, `unwrap_or`, `ok_or`, `map_err`… e correção do vazamento de erro interno |
| [RFC-050](rfcs/rfc-050-pattern-matching-completeness.md) | **`match` Completo** | P1 | Wildcard `_`, guards `if` e `match` como expressão — sem afrouxar a exaustividade |

### Eixo 2 — Performance do Ciclo de Desenvolvimento

| RFC | Título | Prioridade | Descrição |
|---|---|---|---|
| [RFC-051](rfcs/rfc-051-interpreter-performance.md) | **Avaliação Síncrona + Slots** | **P0** | Análise de efeito para eliminar `Promise` por nó, e resolução estática de escopo. Meta: **≥ 10×** |
| [RFC-052](rfcs/rfc-052-benchmark-and-perf-budget.md) | **Benchmarks e Orçamento** | P1 | 7 casos nos dois modos, `baseline.json` versionado e gate de regressão no CI |

### Eixo 3 — Escala de Código

| RFC | Título | Prioridade | Descrição |
|---|---|---|---|
| [RFC-053](rfcs/rfc-053-module-visibility.md) | **Visibilidade (`pub`)** | P1 | Privado por padrão, com migração automática via `flex fix --visibility` |
| [RFC-054](rfcs/rfc-054-cli-fmt-and-check.md) | **`flex fmt` / `check` / `fix`** | P2 | Formatador na CLI (hoje só na extensão VSCode), validação sem execução e migrações |

---

## 🎯 Caso de Uso de Referência: *FlexBank Ports & Adapters*

`examples/11_flexbank_hexagonal` reescreve o núcleo do FlexBank em arquitetura hexagonal real — **hoje inexprimível**:

```flexlang
pub trait Repository<T> {                        // porta genérica (RFC-047 + RFC-048)
    func find_by_id(self, id: String) -> Result<Option<T>, RepoError>;
}

struct TransferService { repo: dyn Repository<Account> }   // injeção de dependência

impl TransferService {
    func transfer(self, from: String, amount: Decimal) -> Result<Receipt, DomainError> {
        let origem = self.repo.find_by_id(from)?              // combinadores (RFC-049)
            .ok_or(DomainError.NotFound(from))?;
        match origem.status {
            Status.Blocked { return Result.Err(DomainError.Blocked(from)); },
            _ { }                                             // wildcard (RFC-050)
        }
        // ...
    }
}
```

```flexlang
let service = TransferService { repo: PostgresAccountRepo.new(pool) };  // produção
let service = TransferService { repo: InMemoryAccountRepo.new() };      // teste, sem banco
```

**Cada linha depende de uma lacuna do diagnóstico.** Se esse exemplo compila, roda idêntico nos dois modos, e o domínio é testado sem Postgres, a v0.5.0 atingiu seu objetivo.

---

## ⚠️ Fora de Escopo (decidido, não esquecido)

- **Gerenciador de pacotes (`flex mod`).** É o maior item do backlog, mas **precisa vir depois desta release**: pacotes publicados hoje seriam escritos sem generics, sem traits como tipo e sem `pub` — exporiam `Any` nas assinaturas e todo o interior como API pública, e isso vira compatibilidade permanente. **Alvo: v0.6.0.**
- **Monomorfização de generics, compilação incremental, `flex lsp` na CLI, destructuring de struct em padrões.** Justificativas individuais no [`prd.md`](prd.md) §5.

---

## 📊 Metas Mensuráveis

| Métrica | Hoje | Meta v0.5.0 |
|---|---|---|
| `fib(27)` interpretado | 2,31 s | **≤ 250 ms** (≥ 10×) |
| `flex test` (suíte completa) | referência | **≥ 3× mais rápido** |
| Casos especiais de `Result`/`Option` no checker | vários | **zero** |
| Erro interno vazando para o usuário | sim | **nenhum** |
| Domínio testável sem banco | impossível | **homologado** |
