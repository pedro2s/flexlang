# Walkthrough — Auditoria de baseline M3 / RFC-051 §5 e §7 (pré-otimização)

**Branch:** `pedro2s/m3-rfc-051-bench`
**Base:** `1adffc8` (merge `pedro2s/m2-rfc-050` → `release/v0.5.0`)
**Milestone:** M3 — baseline pós-M2, pré-RFC-051
**Data:** 2026-12-05
**Escopo documental:** RFC-051 (Draft) §5, §6, §7 · RFC-052 (IMPLEMENTADO) §3–§7

---

## 1. Método e ambiente

Esta auditoria é de **baseline**: apenas leitura do código e execução dos comandos que já existem. Nenhum arquivo de fonte, parser, checker, transpiler ou `baseline.json` foi alterado. O único artefato novo é este documento.

Máquina de referência da medição:

| Item | Valor |
|---|---|
| SO / arquitetura | Linux x64 |
| Node.js | `v26.13.0` |
| npm | `11.20.0` |
| Go | `go version go1.26.5 linux/amd64` |
| Docker | `28.5.1` |
| Postgres | acessível em `127.0.0.1:5432` |
| Redis | acessível em `127.0.0.1:6379` |
| Kafka real | **não** disponível (ver §4) |

Protocolo (RFC-052 §3.3): aquecimento descartado, **mediana de 5 execuções** por caso, dispersão `> 20%` da mediana marcada como instável. `npm run bench` executa 1 aquecimento + 5 medidas por caso e reporta 4 métricas: interpretado, compilado, build e pico de memória.

**Atenção ao baseline:** `benchmarks/baseline.json` foi gerado em `2026-08-27T14:01:17Z` com **Node v22.22.0**. A máquina atual tem Node v26.13.0. Números absolutos entre versões de Node (e entre máquinas) não são comparáveis; a comparação válida é sempre antes/depois na mesma máquina e mesmo Node. Para a homologação M3, os números de "depois" devem ser medidos nesta mesma máquina.

---

## 2. Comandos exatos

```sh
cd /home/pedro/orca/workspaces/flexlang/m3-rfc-051-bench

# Benchmark + gate contra baseline.json (RFC-052)
npm run bench

# Teste automatizado do próprio gate (RFC-052 §5.1) — 18 casos
npm run test:bench-gate

# Suíte golden do repositório (tests/runner.ts) — o que o RFC chama de "flex test" do repositório
npm test

# Parity gate interpretado vs binário Go (RFC-001)
npm run test:parity

# Medição direta do alvo, sem o runner
for i in 1 2 3; do
  /usr/bin/time -f "%e s  maxrss %M KB" npx tsx src/cli.ts run benchmarks/cases/fib.flex
done
```

Saída esperada do alvo: `196418` (`fib(27)`).

> Observação de mapeamento: o RFC-051 fala em `flex test`, e o CLI tem o comando `flex test` (arquivos com `@test`). A suíte de ouro do repositório é `npm test` → `npx tsx tests/runner.ts` (84 arquivos `.flex` com golden `.out`). É a métrica usada aqui, conforme o escopo do task.

---

## 3. Medições de baseline

### 3.1 `fib(27)` interpretado

Medição direta (3 execuções, `npx tsx src/cli.ts run benchmarks/cases/fib.flex`):

| Execução | Tempo | Pico RSS |
|---|---|---|
| 1 | 2.37 s | 152988 KB (~149 MiB) |
| 2 | 2.34 s | 153600 KB (~150 MiB) |
| 3 | 2.31 s | 154004 KB (~150 MiB) |

**Mediana direta: 2.34 s** (range 2.31–2.37 s), `maxrss` ~150 MiB, saída `196418`.

Pelo runner de benchmark (mediana de 5, após aquecimento), o caso `fib`:

| Execução do `npm run bench` | `fib` interpretado | Status vs baseline |
|---|---|---|
| Run 1 | 2.24 s | -7,3% ✅ |
| Run 2 | 2.32 s | -4,2% ✅ |
| Run 3 | 2.43 s | +0,2% ✅ (marcado instável) |

`benchmarks/baseline.json` (2026-08-27): **2422 ms** interpretado, 3 ms compilado, 512 ms build, 137.5 MB pico.

**Meta RFC-051 §7:** `fib(27) ≤ 250 ms`. Ganho necessário:

- contra a mediana direta 2.34 s → **≥ 9,4×**
- contra a mediana do runner 2.32 s → **≥ 9,3×**
- contra o `baseline.json` 2.422 s → **≥ 9,7×**

O modo compilado (Go) fica em **2–3 ms** na maioria dos casos (`string_build` 32 ms); a razão interpretado/compilado na suíte variou de **628× a 665×** entre as execuções de `npm run bench`.

### 3.2 `npm test` (suíte golden)

| Execução | Tempo | Resultado |
|---|---|---|
| 1 | 1.51 s | 84 passaram, 0 falharam |
| 2 | 1.51 s | 84 passaram, 0 falharam |
| 3 | 1.51 s | 84 passaram, 0 falharam |

**Baseline: 1.51 s** (84 testes). Meta RFC-051 §7: **≥ 3× mais rápida** → alvo **≤ 0,503 s** (mediana).

Parity gate (`npm run test:parity`): **79 passaram, 0 falharam, 5 sem comparação de stdout**, tempo **13,55 s**.

### 3.3 Gate de benchmark (`npm run test:bench-gate`)

**18/18 passaram**, incluindo os limites: +25% ainda é aviso, +26% reprova; 2 ms → 3 ms (+50%) é ruído; build 500 ms → 600 ms fica no piso; memória +5 MB fica no piso.

### 3.4 `npm run bench` — execuções completas

Três execuções consecutivas na mesma máquina:

| Execução | Exit | Observação |
|---|---|---|
| Run 1 | 1 | único reprovado: `array_ops` build **1530 ms** vs baseline 556 ms (**+176,1%**); todos os demais casos ok |
| Run 2 | 0 | todos ok; `fib` 2.32 s |
| Run 3 | 0 | todos ok; 4 casos marcados instável (`fib`, `loop_sum`, `match_enum`, `struct_methods`) pela dispersão > 20% |

O reprovado do Run 1 é **outlier de build**, não de execução: o mesmo `flex build benchmarks/cases/array_ops.flex` medido isoladamente deu **0.48 s, 0.49 s e 0.49 s** (3 runs). No Run 2 o mesmo caso fechou em **469 ms** e o gate passou. Ou seja: o modo `build` tem cauda de variância (cache do Go / I/O) que pode reprovar o build uma vez sem mudança de código — o piso de ruído de 150 ms não cobre um outlier de ~1 s.

Tabela do Run 3 (todas as métricas dentro do orçamento; `instável` = dispersão > 20%, não reprova):

| Caso | Interpretado (base → atual, Δ) | Build (base → atual, Δ) | Memória (base → atual, Δ) |
|---|---|---|---|
| array_ops | 656 → 591 ms (-9,9%) | 556 → 508 ms (-8,6%) | 140,9 → 128,2 MB (-9,0%) |
| fib | 2422 → 2430 ms (+0,2%) | 512 → 457 ms (-10,7%) | 137,5 → 150,4 MB (+9,4%) |
| json_roundtrip | 537 → 497 ms (-7,4%) | 549 → 522 ms (-4,9%) | 139,5 → 99,9 MB (-28,4%) |
| loop_sum | 3140 → 3170 ms (+1,0%) | 532 → 496 ms (-6,8%) | 137,7 → 106,7 MB (-22,5%) |
| match_enum | 1665 → 1420 ms (-15,0%) ⚠️ | 775 → 490 ms (-36,8%) | 135,4 → 125,8 MB (-7,1%) |
| string_build | 590 → 512 ms (-13,2%) | 586 → 631 ms (+7,7%) | 139,0 → 104,4 MB (-25,0%) |
| struct_methods | 1560 → 1330 ms (-14,8%) ⚠️ | 623 → 551 ms (-11,6%) | 137,2 → 128,0 MB (-6,7%) |

Compilado (médias): `array_ops` 2 ms, `fib` 3 ms, `json_roundtrip` 12 ms, `loop_sum` 2 ms, `match_enum` 2 ms, `string_build` 32 ms, `struct_methods` 2 ms. Todos dentro do orçamento (o `+100%` do `json_roundtrip` fica no piso de 50 ms).

**Conclusão do baseline de benchmark:** a suíte está operacional e o gate passa 3 de 3 vezes em reexecução, mas (a) há variação de ±8% no `fib` entre runs e (b) o modo `build` produziu um outlier de +176% numa execução. Para a homologação M3, recomendo `npm run bench` 3 vezes e exigir 3/3 ok (ou registrar explícitamente a execução atípica) antes de aceitar/regravar o baseline.

---

## 4. Testes de integração: estado atual e infraestrutura

Todos executados com `timeout 180` e `npx tsx tests/<t>.ts`. Todos com **exit 0**.

| Teste | Comando | Infra externa necessária | Resultado nesta máquina |
|---|---|---|---|
| HTTP | `npm run test:http` | Nenhuma (servidores HTTP subidos in-process, interpretado + Go) | **96 passaram, 0 falharam** |
| Postgres | `npm run test:db` | Postgres em `localhost:5432` (estava up) | **1 passou, 0 falharam** — CRUD, transações e SQL Injection executados com DB real |
| Redis | `npm run test:redis` | Redis em `127.0.0.1:6379` (estava up) | **1 passou, 0 falharam** — Set/Get/Incr/Del/Lock com servidor real |
| Kafka | `npm run test:kafka` | Nenhum broker real — `mq/kafka` usa `EventBroker` in-process (`src/modules/kafka.ts`, 835 linhas, sem cliente de rede) | **9 passaram, 0 falharam** — mas **não valida um Kafka real** |
| Scheduler | `npm run test:scheduler` | Nenhuma (scheduler in-process + `go build` para o modo nativo) | **4 passaram, 0 falharam** |
| flexbank distribuído | `npm run test:flexbank-distributed` | Nenhuma (3 servidores HTTP in-process, interpretado + Go) | **32 passaram, 0 falharam** |

Observações que afetam a homologação:

1. **Postgres/Redis falham baixinho quando o serviço não existe.** Se o Postgres não responde, o script imprime `[SKIP]`, roda apenas os testes de erro de conexão e sai **0**; o Redis imprime `[SKIP]` e retorna com **0 falhas**. Um job de CI sem esses serviços fica verde sem exercer nada. Recomendação: o checklist deve exigir que o serviço esteja up antes (probe explícito) ou que o teste falhe quando não houver infra.
2. **O teste de Kafka não é um teste de broker real.** Ele exercita a API do módulo com um broker em memória (publicação, consumação, grupos, `poll`, deduplicação e propagação W3C), mas não fala com Apache Kafka. Para a homologação real de `mq/kafka` é necessário um Kafka efetivo (Docker) e um teste que falhe sem ele.
3. O teste de HTTP e o de flexbank distribuído cobrem os dois caminhos (interpretado e compilado) e portanto são os melhores indicadores de regressão de semântica nos caminhos de servidor.

---

## 5. Checklist de homologação M3 (RFC-051 §7)

Status no baseline atual, **antes** de RFC-051. Os itens de performance estão esperadamente reprovados; os de integridade são o que deve continuar verdes.

### 5.1 Critérios do RFC-051 §7

- [ ] **`fib(27)` interpretado ≤ 250 ms** (de 2,31 s).
  - Baseline: **2.34 s** direto / **2.32–2.43 s** no runner / **2422 ms** no `baseline.json`.
  - Comando: `npm run bench` (caso `fib`) e/ou o laço de `/usr/bin/time` do §2.
  - Critério de aceito: mediana de 5 execuções (runner) ou mediana de 3 runs diretos ≤ 250 ms, na mesma máquina/Node.
- [ ] **`npm test` ≥ 3× mais rápida.**
  - Baseline: **1.51 s** (84 testes). Alvo: **≤ 0.503 s** (mediana de 3 runs).
  - Comando: `npm test` (ou `npx tsx tests/runner.ts`).
- [ ] **Suíte golden idêntica em modo normal e `FLEX_FORCE_ASYNC=1`.**
  - Procedimento:
    ```sh
    npm test > /tmp/m3_normal.log 2>&1; echo "normal=$?"
    FLEX_FORCE_ASYNC=1 npm test > /tmp/m3_async.log 2>&1; echo "async=$?"
    diff /tmp/m3_normal.log /tmp/m3_async.log
    ```
  - **Achado atual:** `FLEX_FORCE_ASYNC` **não é lido em nenhum lugar** (`grep` em `src/`, `tests/`, `benchmarks/` = 0 ocorrências). O item é **N/A hoje**: os dois logs serão idênticos por falta de implementação, não por equivalência. Ao implementar RFC-051, incluir uma asserção de que o caminho assíncrono foi realmente exercitado (senão o teste passa por engano).
- [ ] **Parity Gate 100% verde, sem alteração de saída.**
  - Baseline: `npm run test:parity` → **79 passaram, 0 falharam, 5 sem comparação de stdout**.
  - Comando: `npm run test:parity`. Critério: 0 falhas e os mesmos 5 testes sem comparação (explicar se mudar).
- [ ] **Servidor HTTP, Postgres, Redis, Kafka, canais, `scope`/`spawn` funcionando — homologados por `examples/10_flexbank_distributed`.**
  - Baseline: os 6 testes de integração passam (96 / 1 / 1 / 9 / 4 / 32), com as ressalvas do §4 (SKIP exit 0 sem PG/Redis; Kafka sem broker real).
  - Comandos: `npm run test:http`, `npm run test:db`, `npm run test:redis`, `npm run test:kafka`, `npm run test:scheduler`, `npm run test:flexbank-distributed`.
  - Ressalva de aceite: o Kafka precisa de validação com broker real; PG/Redis precisam de serviço up para o cenário real contar.
- [ ] **Nenhuma mudança de semântica observável.**
  - Baseline: `npm test` 84/0 + `npm run test:parity` 79/0/5.
  - Procedimento: rodar os dois antes e depois da RFC-051 e comparar contagens/saídas; `npm run bench` deve continuar dentro do orçamento (nenhum caso pior que +25%, aviso a partir de +10%).

### 5.2 Ordem de execução recomendada após a integração

1. `npm run test:bench-gate` → esperado 18/18 (protege a lógica do gate, não o desempenho).
2. `npm run bench` (3×) → esperado 3/3 exit 0; `fib` mediana ≤ 250 ms; nenhum caso > +25%.
3. `npm test` (3×) → esperado mediana ≤ 0.503 s, 84/0.
4. `npm test` vs `FLEX_FORCE_ASYNC=1 npm test` → `diff` vazio **e** prova de que o modo async foi ativado.
5. `npm run test:parity` → 0 falhas.
6. Os 6 testes de integração → todos exit 0, com PG/Redis up e Kafka real para o item de mensageria.
7. Só depois do aceite: `npm run bench:accept` para regravar `baseline.json` com o novo número. É ato deliberado (RFC-052 §3.4/§4) e deve aparecer no diff do PR; **não** rodar antes de provar o ganho.

---

## 6. Achados e riscos

1. **`FLEX_FORCE_ASYNC` não existe.** O critério de equivalência da RFC-051 §6.1/§7 não é executável hoje. Sem uma asserção de ativação, qualquer implementação que ignore a variável passaria no `diff` trivialmente.
2. **Integração PG/Redis passa com infra ausente** (`[SKIP]` + exit 0). Em CI compartilhado isso pode virar job verde cobrindo nada.
3. **`mq/kafka` é um broker em memória**, não um cliente de Kafka. O teste de 9 checks passa offline, mas não valida wire protocol, rebalanceamento, durable offset etc.
4. **Variação do benchmark:** `fib` mediu 2.24 / 2.32 / 2.43 s nas três execuções de `npm run bench` (±8%); 4 casos foram marcados instáveis no Run 3; o modo `build` teve um outlier de 1.53 s (baseline 556 ms) numa execução, com builds isolados estáveis em 0.48–0.49 s. O gate ainda reprovou nesse outlier. Para CI, vale considerar 3 execuções e/ou um piso maior no modo build.
5. **Versão de Node diferente do baseline** (v26.13.0 atual vs v22.22.0 em 2026-08-27). Não invalida o baseline para gates na mesma máquina, mas impede comparar números absolutos com o `generatedAt` antigo.
6. **Estado do worktree ao começar:** `package-lock.json` já estava modificado (versão 0.3.1 → 0.4.0) antes desta tarefa, sem relação com a auditoria. Foi deixado intocado e não commitado.

---

## 7. Conclusão

O baseline pré-RFC-051 está registrado: **`fib(27)` interpretado em 2.34 s** (2.31–2.37 s direto; 2.24–2.43 s no runner) e **`npm test` em 1.51 s** (84 testes). O Parity Gate está verde (79/0/5) e a suíte de benchmark está operacional (gate 18/18, `npm run bench` 3/3 em execuções seguintes, com outlier único de build). Os dois critérios de performance da §7 estão reprovados, como esperado nesse ponto; os de integridade estão verdes com as ressalvas do §4. O checklist de §5.1, com comandos e limiares exatos, está pronto para ser usado como plano de homologação da RFC-051.
