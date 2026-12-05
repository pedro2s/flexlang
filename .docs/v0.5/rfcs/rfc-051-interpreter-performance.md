# RFC-051 — Interpretador: Avaliação Síncrona e Resolução Estática de Escopo

> **Status:** IMPLEMENTADO · **Prioridade:** P0 — bloqueante · **Depende de:** nada
> **Toca:** `src/interpreter.ts`, `src/checker.ts` (passe de resolução), `src/ast.ts`, `src/modules/*` (marcação de efeito)
> **Meta:** `fib(27)` de **2,31 s → ≤ 250 ms** (ganho ≥ 10×)

---

## 1. Motivação

O modo compilado cumpre a promessa de performance. O interpretado, não — e é ele que o desenvolvedor usa o dia inteiro (`flex run`, `flex test`, `flex run --watch`).

Medição na mesma máquina, mesmo algoritmo (`fib(27)`, ~600 mil chamadas):

| Execução | Tempo | Relativo ao Go |
|---|---|---|
| `flex build` → binário Go | **0,002 s** | 1× |
| Node.js puro (mesmo algoritmo em JS) | 0,023 s | 11× |
| `flex run` (interpretado) | **2,31 s** | **~1.150×** |

Interpretadores em árvore são naturalmente ~10–50× mais lentos que código nativo; **100× mais lento que o próprio JavaScript que o hospeda não é natural — é overhead evitável.** Duas causas dominam, e ambas são estruturais.

### 1.1 Assincronia universal (custo dominante)

```
src/interpreter.ts:174   private async evaluateStmt(stmt, env): Promise<void>
src/interpreter.ts:400   private async evaluateExpr(expr, env): Promise<any>
```

Ambos os avaliadores são `async`. Em V8, uma função `async` que retorna aloca uma `Promise` e agenda um *microtask* para cada retorno — **por nó da AST avaliado**, mesmo em código 100% síncrono. `fib(27)` avalia dezenas de milhões de nós; cada um paga alocação e agendamento que nenhum deles usa.

A assincronia entrou por um motivo legítimo (RFC-008: servidor HTTP, canais, `scope`/`spawn`), mas foi aplicada **globalmente** — o caminho de I/O contaminou o caminho aritmético.

### 1.2 Resolução dinâmica de escopo

`Environment.get` faz `Map.has()` seguido de `Map.get()` (duas buscas por acesso) e sobe a cadeia de pais comparando **nomes** a cada nível. Em `fib`, ler `n` dentro do corpo percorre a cadeia toda vez, em toda chamada. O endereço da variável é estático — é conhecido em tempo de compilação — mas é redescoberto em runtime a cada acesso.

---

## 2. Não-objetivos

- **Compilar para bytecode / VM.** Ganho maior, custo muito maior, e mudaria a arquitetura descrita no ADR-001. Se os ganhos desta RFC forem insuficientes depois de medidos (RFC-052), aí a discussão se justifica com dado.
- **JIT ou geração de closures.** Mesma justificativa.
- **Otimizar o transpiler Go.** Já está em 0,002 s; não há problema a resolver.
- **Mudar qualquer semântica observável.** Esta RFC é puramente de execução: o Parity Gate existente é o seu contrato.

---

## 3. Design — Parte 1: Avaliação Síncrona com Análise de Efeito

### 3.1 A ideia

Nem todo programa precisa de assincronia; **quase nenhum trecho quente precisa**. A proposta é ter **dois avaliadores** e escolher estaticamente:

- `evalSync(node, env)` — retorna o valor diretamente, sem `Promise`;
- `evalAsync(node, env)` — o avaliador atual, para trechos que podem suspender.

A escolha é feita por uma **análise de efeito** em tempo de compilação, não em runtime.

### 3.2 A análise

Um passe sobre o grafo de módulos marca cada função com `maySuspend: boolean`:

1. **Sementes.** São suspensivas: métodos de módulos nativos que fazem I/O (`net/http` cliente e `server.start`, `db/postgres`, `db/redis`, `mq/kafka`, `core/scheduler`, `std/fs`), `Channel.send`/`recv`, `scope` e `spawn`.
2. **Propagação transitiva.** Uma função que chama uma função suspensiva é suspensiva. Itera até ponto fixo sobre o grafo de chamadas.
3. **Conservadorismo em chamada indireta.** Closure passada como valor, método via `dyn Trait` (RFC-048) ou qualquer alvo não resolvível estaticamente é tratado como **suspensivo**. Errar para o lado seguro custa performance naquele trecho; errar para o outro lado quebraria o programa.

O resultado é anotado na AST (`FunctionDeclaration.maySuspend`), e o despacho no ponto de chamada é uma leitura de campo — não há verificação em runtime.

### 3.3 Fronteira entre os dois mundos

Uma função síncrona **nunca** pode chamar uma suspensiva — a análise garante isso por construção (se chamasse, seria marcada suspensiva). O caminho inverso é trivial: `evalAsync` chama `evalSync` e usa o valor diretamente.

`fib` é puramente aritmética: cai inteiramente em `evalSync`. Um handler HTTP que consulta Postgres é suspensivo — mas o corpo aritmético *dentro* dele continua avaliado por `evalSync`, porque a análise é por função, e blocos sem chamada suspensiva dentro de uma função suspensiva também podem usar o caminho rápido.

### 3.4 Custo de manutenção — o principal risco desta RFC

Dois avaliadores significam dois lugares para implementar cada nó novo da AST, com risco de divergirem. Mitigação em três camadas:

1. **Origem única.** Os dois avaliadores são gerados a partir do mesmo corpo, mantido em um só lugar (a diferença é apenas `await`), evitando duas cópias escritas à mão.
2. **Teste de equivalência.** Toda a suíte golden roda forçando `evalAsync` para tudo (variável de ambiente `FLEX_FORCE_ASYNC=1`), provando que os dois caminhos produzem saída idêntica.
3. **Exaustividade de tipos.** O `switch` sobre `Expr`/`Stmt` é exaustivo em TypeScript; um nó novo não compila até ser tratado nos dois.

---

## 4. Design — Parte 2: Resolução Estática de Escopo (Slots)

### 4.1 Passe de resolução

Um passe entre a checagem e a execução percorre a AST mantendo a pilha de escopos léxicos e anota **cada** `Identifier` com o par `(depth, slot)`:

- `depth` — quantos ambientes subir (0 = escopo atual);
- `slot` — índice do valor dentro daquele ambiente.

É a técnica clássica de *resolver* de interpretadores em árvore, e a informação necessária já existe no compilador: a estrutura léxica está fixada desde o parse.

### 4.2 Ambiente como array

```ts
class Environment {
  private slots: any[];              // era Map<string, any>
  constructor(public parent?: Environment, size?: number) { this.slots = new Array(size ?? 0); }
  getAt(depth: number, slot: number): any { let e: Environment = this; for (let i = 0; i < depth; i++) e = e.parent!; return e.slots[slot]; }
}
```

O acesso deixa de ser "duas buscas em hash + comparação de string por nível" e passa a ser "N saltos de ponteiro + índice de array", com N conhecido e tipicamente 0 ou 1.

### 4.3 Casos que continuam por nome

Globais do módulo, símbolos importados e propriedades de struct continuam resolvidos por nome — são poucos, não estão no laço quente, e forçá-los a slots complicaria a resolução entre arquivos sem ganho mensurável. `getAt` é usado quando o resolver produziu um endereço; o caminho por nome permanece como *fallback*.

---

## 5. Ganhos Esperados e Como Serão Verificados

| Otimização | Ganho estimado | Base |
|---|---|---|
| Eliminar `Promise` por nó (§3) | 5–15× | remoção de alocação + microtask no laço quente |
| Slots em vez de cadeia de `Map` (§4) | 1,5–3× | remoção de hashing e comparação de string por acesso |

A estimativa combinada supera com folga a meta de 10×, mas **estimativa não é resultado**: a RFC-052 institui a medição contínua, e o critério de aceite (§7) é o número medido, não o esperado. Se a Parte 1 sozinha já atingir a meta, a Parte 2 continua valendo por reduzir alocação em recursão profunda — mas passa a ser avaliada pelo seu próprio número.

---

## 6. Plano de Testes

1. **Equivalência (o teste central):** suíte golden completa executada duas vezes — modo normal e `FLEX_FORCE_ASYNC=1` — com saída idêntica. Prova que a bifurcação não alterou semântica.
2. **Parity Gate:** inalterado e obrigatório; nenhuma saída pode mudar em nenhum dos dois modos.
3. **Correção da análise de efeito** (o risco real):
   - função que chama Postgres via **closure** passada como parâmetro → deve ser marcada suspensiva (conservadorismo do §3.2);
   - método suspensivo chamado via `dyn Trait` (RFC-048) → suspensivo;
   - recursão mútua entre função pura e suspensiva → ambas suspensivas (ponto fixo);
   - handler HTTP com laço aritmético → o laço usa o caminho síncrono, o handler permanece assíncrono.
4. **Escopo:** closure capturando variável de escopo externo em profundidade 2+; sombreamento de nome; recursão; `for` com variável de laço por iteração — todos preservando semântica (`tests/21_closures` continua verde).
5. **Performance:** `fib(27)` ≤ 250 ms; suíte `flex test` ≥ 3× mais rápida (medido pela RFC-052).

---

## 7. Critério de Aceite

- [ ] `fib(27)` interpretado em **≤ 250 ms** (de 2,31 s).
- [ ] `flex test` da suíte do repositório **≥ 3× mais rápido**.
- [ ] Suíte golden idêntica em modo normal e `FLEX_FORCE_ASYNC=1`.
- [ ] Parity Gate 100% verde, sem alteração de saída.
- [ ] Servidor HTTP, Postgres, Redis, Kafka, canais, `scope`/`spawn` funcionando — homologados pelo `examples/10_flexbank_distributed`.
- [ ] Nenhuma mudança de semântica observável.

---

## 8. Alternativas Consideradas

- **Manter tudo `async` e otimizar em volta** — descartada: o custo é intrínseco à `Promise` por nó; nenhuma micro-otimização o remove.
- **Tornar tudo síncrono e bloquear no I/O** — inviável: o servidor HTTP e o `scheduler` dependem do event loop do Node; bloquear o congelaria.
- **Um único avaliador com verificação de *thenable* em runtime** (`if (v instanceof Promise) ...`) — descartada: mantém o custo no caminho quente e adiciona ramo imprevisível a cada nó.
- **Bytecode/VM** — descartada nesta release (§2): ganho maior, mas troca a arquitetura antes de haver medição contínua para justificar.
- **Só slots, sem mexer na assincronia** — descartada: ataca a causa menor (~2×) e deixa a dominante (~10×) intocada.
