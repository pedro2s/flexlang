# RFC-052 — Suíte de Benchmarks e Orçamento de Performance

> **Status:** IMPLEMENTADO · **Prioridade:** P1 · **Depende de:** RFC-051 (é o instrumento que a valida)
> **Toca:** `benchmarks/` (novo), `.github/workflows/ci.yml`, `package.json`

---

## 1. Motivação

A FlexLang afirma ser uma linguagem para "backends performáticos" e **nunca mediu a própria performance**. Não existe `benchmarks/` no repositório, nenhum número em documentação, nenhum gate de CI. Todos os dados de performance citados nesta release foram produzidos manualmente durante a análise — e sumiriam junto com ela.

Isso já custou caro uma vez, e o precedente está documentado: o defeito de paridade da divisão (RFC-013) sobreviveu a nove RFCs **porque a área não tinha teste**. Performance está hoje exatamente naquele estado: sem medição contínua, uma regressão de 3× em `evaluateExpr` passaria despercebida até um usuário reclamar.

Há um agravante de sequência: a RFC-051 promete 10× de ganho. Sem instrumento de medição, essa promessa não é verificável — e uma otimização não verificada é indistinguível de uma otimização não feita.

---

## 2. Não-objetivos

- **Micro-benchmarks de funções internas do compilador.** Medir `Environment.get` isoladamente otimiza o que é fácil de medir, não o que o usuário sente.
- **Comparação de marketing com outras linguagens.** O valor está em detectar regressão contra a própria versão anterior.
- **Profiling contínuo em produção.** `core/telemetry` (RFC-039) cobre a aplicação do usuário; aqui o alvo é o compilador.

---

## 3. Design

### 3.1 Estrutura

```
benchmarks/
  cases/
    fib.flex             # recursão e chamada de função
    loop_sum.flex        # laço numérico apertado
    string_build.flex    # concatenação e interpolação
    array_ops.flex       # map/filter/reduce sobre coleção
    struct_methods.flex  # despacho de método e acesso a campo
    match_enum.flex      # pattern matching em laço
    json_roundtrip.flex  # parse/stringify (stdlib, RFC-033)
  baseline.json          # números de referência versionados
  runner.ts
```

Os casos foram escolhidos por **cobrirem os caminhos quentes reais de um backend** — chamada de função, laço, string, coleção, despacho, matching, serialização — e não por serem fáceis de medir.

### 3.2 O que é medido

Cada caso roda nos **dois modos**:

| Métrica | Por quê |
|---|---|
| Tempo interpretado (`flex run`) | o ciclo de desenvolvimento (RFC-051) |
| Tempo compilado (binário Go) | a produção |
| Tempo de `flex build` | o custo de compilar, que o desenvolvedor paga a cada deploy |
| Pico de memória (interpretado) | detecta vazamento por reload no `--watch` |

Medir os dois modos serve a um segundo propósito, além da regressão: a **razão entre eles** é o custo real de escolher `flex run` em vez de `flex build`, e é o número que orienta se vale continuar investindo no interpretador.

### 3.3 Metodologia (para o número significar algo)

- **Aquecimento** descartado (V8 precisa de JIT quente); **mediana de 5 execuções**, não média — mediana resiste a interferência de vizinho na máquina de CI.
- **Desvio reportado**: se a dispersão entre execuções excede 20%, o resultado é marcado como instável e não reprova o build (evita falha por ruído de infraestrutura compartilhada).
- **Máquina de referência**: o *runner* padrão do GitHub Actions. Números absolutos entre máquinas diferentes não são comparáveis; **a comparação válida é sempre contra o `baseline.json` da mesma máquina**.

### 3.4 Orçamento de performance (o gate)

`baseline.json` guarda o número aceito de cada caso. No CI:

| Variação vs. baseline | Ação |
|---|---|
| Melhora, ou piora ≤ 10% | ✅ passa |
| Piora de 10% a 25% | ⚠️ aviso no log do job (não reprova) |
| Piora > 25% | ❌ **reprova o build** |

A faixa de tolerância existe porque runner compartilhado tem ruído; um gate apertado demais seria desligado na primeira semana por falso positivo — e um gate desligado não protege nada.

**Atualizar o baseline é ato deliberado:** um `npm run bench:accept` regrava `baseline.json`, e a mudança aparece no diff do PR. Uma regressão consciente (troca de algoritmo, custo aceito por correção) fica registrada no histórico com justificativa; o que não pode acontecer é ela entrar silenciosamente.

### 3.5 Execução no CI

O gate roda em `pull_request` e em `push` para `main`, em job separado do `test` — benchmark é mais lento e não deve atrasar o retorno do gate de correção, que é o que bloqueia a maioria dos PRs.

---

## 4. Relação com a RFC-051

Esta RFC entrega o instrumento; a RFC-051 é seu primeiro cliente. A sequência importa:

1. Medir e gravar o baseline **antes** de otimizar (os 2,31 s de `fib(27)` viram a linha de partida registrada).
2. Implementar a RFC-051.
3. Provar o ganho com o mesmo instrumento, na mesma máquina — e regravar o baseline com o número novo, que passa a proteger o ganho conquistado.

Sem o passo 1, o ganho da RFC-051 é anedótico. **Recomendação de execução: esta RFC entra antes da RFC-051**, mesmo sendo P1 contra P0 — a prioridade reflete importância para o usuário final, não ordem de implementação.

---

## 5. Plano de Testes

1. O próprio *runner* tem teste: um caso propositalmente 3× mais lento que o baseline **deve** reprovar; um 5% mais lento deve passar.
2. Resultado instável (dispersão > 20%) marca como instável, não reprova.
3. `npm run bench` roda localmente sem Go instalado, pulando os casos compilados com aviso claro — não pode ser exclusivo de quem tem o toolchain completo.
4. O baseline versionado é lido corretamente e a comparação usa mediana.

---

## 6. Critério de Aceite

- [x] `benchmarks/` com os 7 casos da §3.1, rodando nos dois modos.
- [x] `baseline.json` versionado, com os números pré-RFC-051 registrados.
- [x] Gate de CI reprovando regressão > 25% e avisando entre 10% e 25%.
- [x] `npm run bench` e `npm run bench:accept` documentados no README.
- [ ] Ganho da RFC-051 demonstrado por este instrumento, não por medição manual.
      → **bloqueado por dependência**: a RFC-051 ainda está `Draft`. Este critério só
      é verificável depois dela, e é o propósito para o qual o baseline foi gravado.

### Plano de testes (§5)

- [x] Runner tem teste próprio: 3× mais lento reprova, 5% mais lento passa (`tests/benchmark_gate.ts`, 18 casos).
- [x] Resultado instável marca como instável e não reprova.
- [x] `npm run bench` roda sem Go instalado, pulando os casos compilados com aviso claro.
- [x] Baseline versionado lido corretamente, comparação por mediana.

### Ajuste de projeto feito durante a implementação

O gate original comparava apenas percentuais. Isso o tornava inutilizável na prática: os
binários Go rodam em 2–30 ms, onde o custo de criar o processo domina, e uma oscilação de
1 ms vira "+50%". Numa execução contra um baseline recém-gravado, **sem nenhuma mudança de
código**, o gate reprovou quatro métricas. Foi acrescentado um **piso absoluto de ruído**
por métrica (50 ms para tempos de execução, 150 ms para build, 10 MB para memória): a
variação percentual só conta como regressão se a diferença absoluta também o ultrapassar.

A §3.4 já previa o risco — "um gate apertado demais seria desligado na primeira semana por
falso positivo, e um gate desligado não protege nada" —, mas a tolerância percentual sozinha
não bastava para a faixa de valores do modo compilado.

---

## 7. Alternativas Consideradas

- **Gate de valor absoluto** (`fib < 250 ms`) — descartada: falha em máquina lenta e passa em máquina rápida mesmo com regressão real; comparação relativa ao baseline é robusta a hardware.
- **Média em vez de mediana** — descartada (§3.3): média é sensível a um único outlier de infraestrutura.
- **Rodar benchmark no mesmo job dos testes** — descartada (§3.5): atrasa o gate de correção, que é o que a maioria dos PRs precisa.
- **Sem gate, só relatório** — descartada: relatório que ninguém lê é como teste que ninguém roda; foi assim que a regressão de paridade da RFC-013 sobreviveu tanto tempo.
