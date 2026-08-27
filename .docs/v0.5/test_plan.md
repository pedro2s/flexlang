# Plano de Testes — FlexLang v0.5.0 (Language Core Maturity)

> **Status:** Draft · **Complementa:** [`.docs/v0.4/test_plan.md`](../v0.4/test_plan.md)

---

## 1. Estratégia

A v0.5.0 muda o **núcleo** do compilador, não a periferia. Isso inverte o perfil de risco das releases anteriores: um defeito em `src/modules/kafka.ts` afeta quem usa Kafka; um defeito no resolver de escopo ou na análise de efeito afeta **todo programa FlexLang já escrito**.

Daí três princípios que orientam este plano:

1. **Regressão vale mais que cobertura nova.** A suíte existente (57 goldens, parity gate, integração, E2E do FlexBank) é o ativo mais valioso da release: ela define o comportamento atual da linguagem. Nenhuma otimização ou generalização pode alterar uma linha da saída esperada.
2. **Equivalência de caminhos duplos.** A RFC-051 cria dois avaliadores; a RFC-047 reescreve `Result`/`Option` como enums genéricos comuns. Nos dois casos existe um "caminho antigo" contra o qual comparar — e comparar é obrigatório.
3. **Performance é teste, não relatório.** A lição da RFC-013 (defeito de paridade sobreviveu nove RFCs por falta de teste na área) aplica-se igualmente a performance: sem gate, regressão passa.

---

## 2. Matriz de Testes por Camada

| Camada | Alvo | Cobre |
|---|---|---|
| **Golden-file** (`tests/*.flex` + `.out`) | sintaxe e diagnósticos | generics, `dyn`, wildcard, guards, `match`-expressão, `pub`, combinadores, e **todas** as mensagens de erro novas |
| **Parity Gate** (Node vs. Go) | equivalência semântica | despacho dinâmico, ordem de guards, `match`-expressão, combinadores, generics aninhados |
| **Equivalência de avaliador** (`FLEX_FORCE_ASYNC=1`) | RFC-051 | suíte inteira pelos dois caminhos, saída idêntica |
| **Regressão de generalização** | RFC-047 | `Result`/`Option` como enums comuns mantêm todos os goldens byte a byte |
| **Análise de efeito** | RFC-051 §3.2 | closure suspensiva, `dyn` suspensivo, recursão mútua, laço puro dentro de handler |
| **Benchmark** (`benchmarks/`) | RFC-052 | 7 casos, dois modos, gate de 25% |
| **Migração** | RFC-053 | `flex fix --visibility` em projeto real, idempotente |
| **E2E** | integração | `examples/11_flexbank_hexagonal` (novo) + `examples/10_flexbank_distributed` (regressão) |

---

## 3. Testes Críticos por RFC

### RFC-047 (generics) — o risco é regressão silenciosa
- `Result`/`Option` reescritos como enums genéricos comuns: **todos** os goldens existentes intactos, byte a byte. Este é o teste que autoriza a remoção dos casos especiais do checker.
- Aninhamento (`Result<Page<Account>, DbError>`), enum genérico com payload, `impl<T>` com método.
- Negativos: bound ausente, bound não satisfeito, aridade de tipo errada, método genérico em `impl` (§7 da RFC), turbofish faltando.

### RFC-048 (traits como tipos) — o risco é divergência de despacho
- **Array heterogêneo de `dyn Shape`** iterado com chamada de método: prova que resolução por `__structName` (Node) e *itable* (Go) coincidem.
- **Mutação via `dyn`** (`mut self`): valida o receptor por ponteiro no Go.
- Homologação: `TransferService` testado com `InMemoryAccountRepo` **sem Postgres** — o critério de aceite mais importante da release.
- Negativos: struct sem `impl`, trait não *object safe* como `dyn`, `Shape` sem `dyn`.

### RFC-049 (combinadores) — o risco é o vazamento de erro interno voltar
- Varredura automatizada: **nenhuma** saída de erro da suíte contém `"erro interno do compilador"`.
- `unwrap_or_else` não executa a closure quando há valor (verificado por efeito colateral).
- `r.unwrap()` → mensagem citando `expect`/`unwrap_or`, com span.

### RFC-050 (match) — o risco é enfraquecer a exaustividade
- Tabela da §4 da RFC inteira, com ênfase nos três **novos erros**: `_` redundante, braço após `_`, só-guards sem `_`.
- Ordem de guards decidindo o resultado (parity gate) — valida a reescrita em `if` encadeado do Go.

### RFC-051 (performance) — o risco é correção
- Suíte completa com e sem `FLEX_FORCE_ASYNC=1`, saída idêntica.
- Análise de efeito: os quatro casos da RFC §6.3.
- `examples/10_flexbank_distributed` (HTTP + Postgres + Redis + Kafka + scheduler) funcionando — é o teste que prova que a bifurcação não quebrou I/O real.
- Closures, recursão e sombreamento preservados (`tests/21_closures` verde).

### RFC-053 (visibilidade) — o risco é a migração
- `flex fix --visibility` nos `examples/` do repositório: compila depois, idempotente, superfície mínima (nenhum símbolo não-importado recebe `pub`).
- Parity Gate verde após migração — prova de que a migração não mudou comportamento.

---

## 4. Critérios de Aceitação da Release

**Correção (bloqueantes):**
- [ ] 100% dos goldens existentes inalterados (exceto os deliberadamente atualizados pela RFC-053, com diff justificado).
- [ ] Parity Gate 100% verde, incluindo a bateria nova.
- [ ] Suíte idêntica com e sem `FLEX_FORCE_ASYNC=1`.
- [ ] Zero ocorrências de `"erro interno do compilador"` na suíte.
- [ ] `examples/10_flexbank_distributed` (v0.4) executando sem alteração de código além da migração de visibilidade.

**Capacidade (o que a release promete):**
- [ ] `examples/11_flexbank_hexagonal` compila, roda nos dois modos, e o domínio é testado sem banco.
- [ ] Casos especiais de `Result`/`Option` em `src/checker.ts`: **zero**.

**Performance:**
- [ ] `fib(27)` interpretado ≤ 250 ms (de 2,31 s).
- [ ] `flex test` ≥ 3× mais rápido.
- [ ] Nenhuma regressão > 10% no modo compilado.

**Higiene:**
- [ ] `flex fmt --check` verde no repositório inteiro.
- [ ] Status de todas as RFCs 047–054 atualizado e walkthroughs em `.docs/v0.5/walkthroughs/` (AGENTS.md).

---

## 5. Dívida de Teste Reconhecida

- **Overflow de `Int`** continua divergente (Go: wraparound em 64 bits; JS: perda de precisão acima de 2^53). Registrado desde a v0.2, não resolvido aqui.
- **Formatação de `Float` em magnitudes extremas** — coberta por amostragem, não exaustivamente.
- **Análise de efeito é conservadora**, não precisa: chamada indireta sempre suspensiva. Não é defeito de correção, é perda de performance em código que usa closures no caminho quente — mensurável pela RFC-052 e revisável na v0.6.
