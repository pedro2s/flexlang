# Plano de Release — FlexLang v0.5.0

> **Status:** Draft · **Complementa:** [`.docs/v1/release_plan.md`](../v0.1/release_plan.md) (política de versionamento, codinomes e processo de corte)

---

## 1. Escopo e Versionamento

**Versão:** `0.5.0` — MINOR na trilha `0.x`, portanto **pode conter breaking changes** sem ciclo de depreciação (política do `release_plan` da v0.1, §1). Sem codinome: codinomes de astronomia começam em `1.0` ("Orion").

**Breaking changes desta release:**

| Mudança | RFC | Mitigação |
|---|---|---|
| `pub` — visibilidade passa a ser privada por padrão | RFC-053 | `flex fix --visibility` (migração automática, idempotente, diff revisável) |
| `unwrap()` não existe em `Result`/`Option` | RFC-049 | nunca existiu; a mensagem de erro sugere `expect`/`unwrap_or` |

O primeiro afeta todo projeto multi-arquivo existente — inclusive os `examples/` do repositório, que servem de validação da ferramenta de migração.

---

## 2. Milestones de Desenvolvimento

A ordem abaixo não segue a numeração das RFCs; segue **dependência técnica e risco**.

### M0 — Instrumentação (pré-requisito)
| RFC | Entrega |
|---|---|
| RFC-052 | `benchmarks/` + `baseline.json` com os números **pré-otimização** registrados |

> Precisa vir primeiro mesmo sendo P1: sem baseline gravado antes, o ganho da RFC-051 não é demonstrável, apenas alegável.

### M1 — Fundação de Tipos
| RFC | Entrega |
|---|---|
| RFC-047 | Generics de usuário; `Result`/`Option` migrados para enums genéricos comuns |
| RFC-048 | `dyn Trait`, bounds, *object safety* |

> M1 é o maior bloco de risco: mexe em parser, checker e transpiler simultaneamente. O critério de saída é a suíte inteira verde **sem** alteração de golden.

### M2 — Ergonomia da Linguagem
| RFC | Entrega |
|---|---|
| RFC-049 | Combinadores + correção do vazamento de erro interno |
| RFC-050 | Wildcard, guards, `match` como expressão |

### M3 — Performance
| RFC | Entrega |
|---|---|
| RFC-051 | Resolver (slots) + bifurcação sync/async |

> Depende de M1/M2 estarem estáveis: otimizar sobre semântica em movimento produz medição sem sentido.

### M4 — Escala de Código e Ferramental
| RFC | Entrega |
|---|---|
| RFC-053 | `pub` + migração |
| RFC-054 | `flex fmt`, `flex check`, `flex fix` |

### M5 — Homologação
| Entrega |
|---|
| `examples/11_flexbank_hexagonal` (caso de uso de referência do PRD §3.1) |
| Regressão do `examples/10_flexbank_distributed` |
| Gate completo do `test_plan.md` §4 |

---

## 3. Status das Funcionalidades

| RFC | Título | Prioridade | Milestone | Status |
|---|---|---|---|---|
| [047](rfcs/rfc-047-user-generics.md) | Generics de usuário | **P0** | M1 | Draft |
| [048](rfcs/rfc-048-traits-as-types.md) | `trait` como tipo | **P0** | M1 | Draft |
| [049](rfcs/rfc-049-result-option-combinators.md) | Combinadores `Result`/`Option` | **P0** | M2 | Draft |
| [050](rfcs/rfc-050-pattern-matching-completeness.md) | `match` completo | P1 | M2 | Draft |
| [051](rfcs/rfc-051-interpreter-performance.md) | Performance do interpretador | **P0** | M3 | Draft |
| [052](rfcs/rfc-052-benchmark-and-perf-budget.md) | Benchmarks e orçamento | P1 | M0 | Draft |
| [053](rfcs/rfc-053-module-visibility.md) | Visibilidade (`pub`) | P1 | M4 | Draft |
| [054](rfcs/rfc-054-cli-fmt-and-check.md) | `flex fmt`/`check`/`fix` | P2 | M4 | Draft |

**Corte de escopo, se necessário, nesta ordem:** RFC-054 → RFC-053 → RFC-050. As três P0 e a RFC-052 (que valida a RFC-051) não são cortáveis sem invalidar a tese da release.

> RFC-053 e RFC-054 estão acopladas: `flex fix --visibility` é o mecanismo de migração de `pub`. Cortar a 054 sozinha exige entregar o `fix` mesmo assim, ou cortar as duas juntas.

---

## 4. Matriz de Riscos e Mitigações

| # | Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|---|
| R1 | **Bifurcação sync/async diverge** — os dois avaliadores tratam um nó diferente | Média | **Crítico** (bug silencioso em qualquer programa) | Origem única de código; suíte inteira com `FLEX_FORCE_ASYNC=1`; `switch` exaustivo em TS |
| R2 | **Análise de efeito classifica errado** — função suspensiva marcada como pura | Baixa | **Crítico** (`await` perdido, corrida) | Conservadorismo por padrão (indireto = suspensivo); 4 testes dedicados; E2E do FlexBank distribuído |
| R3 | **Generalização de `Result`/`Option` altera semântica** | Média | Alto | Goldens byte a byte como critério de saída do M1 |
| R4 | **Migração de `pub` quebra projetos de usuário** | Alta | Médio | `flex fix --visibility` idempotente, diff revisável, validada nos `examples/` reais |
| R5 | **Generics no Go geram código inválido** (limites do Go) | Média | Alto | Restrição do §7 da RFC-047 barrada no checker, nunca no `go build`; parity gate por construção genérica |
| R6 | **Ganho de performance abaixo da meta** | Média | Médio | Medição desde o M0; se a Parte 1 sozinha atingir a meta, a Parte 2 é reavaliada pelo próprio número |
| R7 | **Escopo maior que o previsto** (8 RFCs no núcleo) | Média | Médio | Ordem de corte explícita na §3; P0 protegido |

**R1 e R2 são os riscos que definem a release.** São os únicos com impacto "crítico" e são ambos da RFC-051 — pela primeira vez o projeto vai otimizar o motor de execução, e otimização que altera semântica é pior que nenhuma otimização. Por isso o critério de aceite dela é equivalência comprovada, não velocidade.

---

## 5. Definition of Done (DoD)

Uma RFC só é considerada concluída quando **todos** os itens abaixo forem verdadeiros:

- [ ] Implementação nos dois modos (interpretado e compilado), com paridade comprovada.
- [ ] Golden tests para o caminho feliz **e** para cada erro novo (com span e mensagem acionável).
- [ ] Nenhum caminho de erro produzindo "erro interno do compilador".
- [ ] Benchmarks sem regressão > 10% no modo compilado.
- [ ] Status da RFC atualizado para `IMPLEMENTADO` (AGENTS.md §1).
- [ ] Walkthrough em `.docs/v0.5/walkthroughs/rfc-0NN.md` (AGENTS.md §3), commitado junto com a implementação.

**A release inteira está pronta quando**, além do acima:

- [ ] Todos os critérios do [`test_plan.md`](test_plan.md) §4 verdes.
- [ ] `examples/11_flexbank_hexagonal` homologado — domínio testado sem banco.
- [ ] `CHANGELOG.md` com a seção `0.5.0`, incluindo os breaking changes da §1 e o comando de migração.
- [ ] README atualizado: generics, `dyn`, combinadores, `pub` e os comandos novos da CLI.
- [ ] Tag `v0.5.0` via `npm version minor` + `git push --follow-tags`; publicação automática pelo pipeline da RFC-010.
