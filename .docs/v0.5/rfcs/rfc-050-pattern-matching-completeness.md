# RFC-050 — `match` Completo: Wildcard, Guards e Expressão

> **Status:** IMPLEMENTADO · **Prioridade:** P1 · **Depende de:** RFC-047 (generics, para `match` sobre tipos genéricos)
> **Toca:** `src/lexer.ts`, `src/parser.ts`, `src/ast.ts`, `src/checker.ts`, `src/interpreter.ts`, `src/transpiler.ts`

---

## 1. Motivação

O `match` da FlexLang tem exaustividade verificada (RFC-002) — a garantia mais valiosa do sistema de tipos — mas **não tem válvula de escape nem poder de discriminação**:

**1. Sem wildcard.** Todo braço precisa nomear uma variante:

```
$ printf 'enum Color { Red, Green, Blue }\nlet c = Color.Green;\nmatch c { Color.Red { print("r"); }, _ { print("outro"); } }\n' > p.flex
$ flex run p.flex
error[E1001]: SyntaxError: Expected token DOT, got LBRACE ('{')
```

Um enum de 20 variantes exige 20 braços mesmo quando a lógica trata uma e ignora o resto. Na prática o desenvolvedor evita enums grandes ou abandona `match` — os dois piores desfechos possíveis para uma linguagem que aposta em tipos algébricos.

**2. Sem guards.** Não há como condicionar um braço:

```flexlang
match transacao {
    Tipo.Pix(valor) { if valor > 1000.0 { alerta(); } else { normal(); } }  // condição vaza p/ dentro
}
```

**3. `match` não é expressão.** É apenas *statement*, então não se atribui o resultado — obriga a `let mut` + atribuição em cada braço, exatamente o padrão que a imutabilidade por padrão da linguagem tenta desencorajar.

---

## 2. Não-objetivos

- **Destructuring de struct** (`Account { id, balance }` como padrão). Valioso, mas independente; a v0.5 cobre padrões de enum, wildcard e binding.
- **Padrões aninhados profundos** (`Ok(Some(x))`). Requer o mesmo motor de padrões da linha acima; fica junto, na v0.6.
- **Padrões de intervalo** (`1..10`) e **or-patterns** (`A | B`). Aditivos, sem impacto no modelo.
- **Exaustividade sobre inteiros/strings.** Continua restrita a enums, onde o conjunto de casos é finito e conhecido.

---

## 3. Design

### 3.1 Wildcard `_`

```flexlang
match status {
    Status.Aprovado { registrar_sucesso(); },
    Status.Recusado(motivo) { registrar_falha(motivo); },
    _ { registrar_outro(); }
}
```

Regras:
- `_` casa qualquer variante não coberta pelos braços anteriores e **satisfaz a exaustividade**;
- deve ser o **último** braço (um braço após `_` é inalcançável — erro de compilação, não aviso);
- `_` sobre um `match` que já é exaustivo é **erro**, não aviso. A justificativa é direta: um `_` redundante hoje é a linha que silenciosamente engole a variante nova de amanhã. Recusar o braço morto preserva o valor da exaustividade, que é justamente ser avisado quando o enum cresce.

### 3.2 Guards

```flexlang
match transacao {
    Tipo.Pix(valor) if valor > 10000.0 { exigir_aprovacao(); },
    Tipo.Pix(valor)                    { processar(valor); },
    _                                  { rejeitar(); }
}
```

A condição é avaliada **após** o padrão casar e ter feito o binding — por isso `valor` está disponível no guard. Braços são testados na ordem de escrita.

**Guards não contam para a exaustividade.** Um `match` cujos únicos braços têm guard exige `_`, mesmo que as condições pareçam cobrir todos os casos: o checker não avalia aritmética de guard, e presumir cobertura seria uma garantia falsa. Essa é a mesma decisão de Rust e Swift, pela mesma razão.

### 3.3 `match` como expressão

```flexlang
let taxa = match conta.tipo {
    Tipo.Corrente { 0.05 },
    Tipo.Poupanca { 0.0 },
    _             { 0.02 }
};
```

Regras:
- todo braço deve produzir o **mesmo tipo**, que é o tipo do `match`;
- o valor do braço é a **última expressão do bloco**, sem `return` (que retornaria da função envolvente, não do braço);
- quando o `match` é usado como *statement*, o tipo dos braços é irrelevante — preserva 100% do código existente.

A forma de expressão só é válida se **todos** os braços produzirem valor; um braço que só executa efeito colateral em um `match` de expressão é erro de tipo (`Void` vs. o tipo esperado), com mensagem apontando o braço divergente.

---

## 4. Impacto na Exaustividade (a garantia que não pode enfraquecer)

| Situação | v0.4 | v0.5 |
|---|---|---|
| Braços cobrem todas as variantes | ✅ compila | ✅ compila |
| Falta variante, sem `_` | ❌ erro | ❌ erro (inalterado) |
| Falta variante, com `_` | — (impossível) | ✅ compila |
| Todas as variantes **e** `_` | — | ❌ erro: `_` inalcançável (§3.1) |
| Só braços com guard | — | ❌ erro: exige `_` (§3.2) |
| Braço após `_` | — | ❌ erro: inalcançável |

O ponto central: adicionar wildcard **não** afrouxa a exaustividade; ela continua obrigatória, e o `_` passa a ser uma forma explícita de satisfazê-la. As três novas condições de erro existem para que o `_` não vire um jeito acidental de desligar a checagem.

---

## 5. Execução

**Interpretador.** `MatchArm` ganha `pattern: "variant" | "wildcard"` e `guard?: Expr`. A avaliação passa a testar padrão e, se casar, avaliar o guard antes de executar o corpo. Como *statement* nada muda; como expressão, o valor do último `Expr` do bloco é o resultado.

**Transpiler Go.** O `switch` com type-switch continua sendo a base (RFC-001 §2):

- **wildcard** → `default:` do `switch`;
- **guard** → o `switch` deixa de poder ser um type-switch puro quando há guard no mesmo tipo, porque Go não aceita condição em `case` de type-switch. O codegen emite, nesses casos, `if` encadeados sobre asserção de tipo (`if v, ok := x.(Tipo_Pix); ok && v.Field0 > 10000 { ... }`), preservando a ordem dos braços;
- **expressão** → Go não tem `switch` como expressão: o codegen declara uma variável de resultado antes do `switch` e atribui em cada braço (`var __m0 float64; switch ... { case ...: __m0 = 0.05 }`), padrão idiomático em Go.

O `default:` gerado para um `match` exaustivo **sem** `_` continua ausente — a exaustividade validada pelo checker é o que permite omiti-lo (decisão preservada da RFC-001).

---

## 6. Plano de Testes

1. **Golden**: wildcard; guard simples; múltiplos guards sobre a mesma variante com ordem significativa; `match` como expressão em `let`, em argumento e em `return`.
2. **Parity Gate**: um `match` com guard cuja ordem dos braços decide o resultado — o teste que prova que a reescrita em `if` encadeados do Go (§5) preservou a semântica de primeira correspondência.
3. **Negativos**:
   - `_` em `match` já exaustivo → braço inalcançável;
   - braço depois de `_`;
   - só braços com guard, sem `_`;
   - braços de tipos diferentes em `match` de expressão;
   - `return` dentro de braço de `match` de expressão (mensagem explicando que retorna da função).
4. **Regressão**: todos os `match` existentes na suíte e nos `examples/` continuam válidos sem alteração — a sintaxe nova é estritamente aditiva.

---

## 7. Critério de Aceite

- [ ] `_` satisfaz exaustividade; braço redundante ou inalcançável é erro.
- [ ] Guards avaliados após binding, na ordem dos braços, sem contar para exaustividade.
- [ ] `match` como expressão com verificação de tipo uniforme entre braços.
- [ ] Paridade completa, incluindo ordem de guards e `match`-expressão.
- [ ] Zero alteração necessária no código existente.

---

## 8. Alternativas Consideradas

- **`_` como aviso quando redundante** — descartada (§3.1): a linguagem não tem sistema de warnings (RFC-014 §3.7), e um aviso ignorado é como o braço morto entra na base.
- **Guards contando para exaustividade** — descartada (§3.2): exigiria provar cobertura de condições arbitrárias; presumir seria garantia falsa.
- **`match` sempre expressão** — descartada: quebraria todo `match` de efeito colateral existente, sem ganho proporcional.
- **Manter apenas *statement* e resolver com função auxiliar** — descartada (§1.3): força `let mut` e atribuição, contrariando a imutabilidade por padrão.
