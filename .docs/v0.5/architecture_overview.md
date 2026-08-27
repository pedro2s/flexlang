# Visão Geral de Arquitetura — FlexLang v0.5.0 (Language Core Maturity)

> **Status:** Draft · **Complementa:** [`.docs/v0.4/architecture_overview.md`](../v0.4/architecture_overview.md)
> **Escopo:** mudanças estruturais no compilador introduzidas pelas RFCs 047–054.

---

## 1. Onde a v0.5.0 Mexe no Compilador

Das v0.2 à v0.4, quase toda entrega foi **aditiva na periferia**: um módulo novo em `src/modules/`, registrado em `registry.ts`, com binding TypeScript de um lado e boilerplate Go do outro. O núcleo (`lexer → parser → checker → interpreter/transpiler`) permaneceu praticamente estável.

A v0.5.0 é a primeira release que **mexe no núcleo em todas as etapas do pipeline**, e isso muda o perfil de risco: um erro aqui não afeta um módulo, afeta toda a linguagem.

```
                        v0.4                              v0.5.0
   ┌──────────┐                              ┌──────────┐
   │  Lexer   │  inalterado                  │  Lexer   │  + `pub`, `dyn`, `_`, `::<>`
   └────┬─────┘                              └────┬─────┘
   ┌────▼─────┐                              ┌────▼─────┐
   │  Parser  │  inalterado                  │  Parser  │  + params de tipo, guards,
   └────┬─────┘                              └────┬─────┘    match-expressão, visibilidade
   ┌────▼─────┐                              ┌────▼─────┐
   │  Loader  │  grafo de módulos            │  Loader  │  + visibilidade por símbolo
   └────┬─────┘                              └────┬─────┘
   ┌────▼─────┐                              ┌────▼─────┐
   │ Checker  │  tipos concretos             │ Checker  │  + substituição de tipo, bounds,
   └────┬─────┘                              └────┬─────┘    object safety, visibilidade
        │                                    ┌────▼─────┐
        │                                    │ Resolver │  ★ NOVO — slots + análise de efeito
        │                                    └────┬─────┘
   ┌────▼──────────────┐                ┌─────────▼─────────┐
   │ Interp. │ Transp. │                │ Interp.  │ Transp.│  interp.: sync/async dual
   └───────────────────┘                └───────────────────┘  transp.: generics Go nativos
```

**O passe novo — `Resolver`** — é a única adição de etapa ao pipeline. Roda depois do checker (precisa dos tipos resolvidos) e antes da execução, e produz duas coisas independentes:

1. **Endereços de variável** `(depth, slot)` para cada `Identifier` — RFC-051 §4;
2. **Marcação de efeito** `maySuspend` por função — RFC-051 §3.2.

Os dois resultados são consumidos apenas pelo interpretador. O transpiler os ignora: em Go, escopo léxico e concorrência são resolvidos pelo próprio compilador Go.

---

## 2. Sistema de Tipos: de Concreto para Paramétrico

A mudança conceitual central da release. `FlexType` ganha um construtor:

```ts
| { kind: "TypeParam"; name: string; bounds: string[] }
```

E o checker ganha uma operação que hoje não existe de forma geral: **substituição**. Resolver `Page<Account>` significa aplicar `{T → Account}` recursivamente em campos, assinaturas de método e bounds.

Esse mecanismo já existia — mas **codificado à mão para dois tipos**. `Result<T,E>` e `Option<T>` funcionam hoje porque o checker tem casos especiais para eles (herança da RFC-002). A v0.5 generaliza a regra e **elimina os casos especiais**: os dois passam a ser enums genéricos comuns declarados na stdlib.

> Critério de sucesso arquitetural desta release: a contagem de casos especiais de `Result`/`Option` em `src/checker.ts` deve cair para **zero**, com todos os goldens existentes intactos. Menos código com mais capacidade é o sinal de que a generalização foi feita certo.

### 2.1 Duas formas de polimorfismo

| Forma | Sintaxe | Resolução | Custo |
|---|---|---|---|
| Estática | `func f<S: Shape>(s: S)` | compilação (bound) | nenhum |
| Dinâmica | `func f(s: dyn Shape)` | runtime (objeto-trait) | uma indireção |

A distinção é explícita na sintaxe porque os custos são diferentes (RFC-048 §3.1).

---

## 3. Interpretador: Bifurcação Síncrono/Assíncrono

A mudança de maior risco da release, e a de maior retorno.

**Hoje:** `evaluateStmt` e `evaluateExpr` são `async`. Toda avaliação aloca `Promise` + microtask, mesmo em aritmética pura — origem dos ~100× de overhead sobre JavaScript puro.

**Depois:** dois avaliadores, escolhidos estaticamente pela marcação de efeito do Resolver.

```
                    ┌─ maySuspend = false ──►  evalSync   (valor direto, sem Promise)
   Resolver ────────┤
                    └─ maySuspend = true  ──►  evalAsync  (caminho atual, com await)
```

Regras invioláveis:
- síncrono **nunca** chama suspensivo (garantido por construção da análise);
- alvo indireto (closure, `dyn Trait`) é **sempre** tratado como suspensivo — conservadorismo é o que preserva correção;
- os dois avaliadores nascem da mesma origem, e a suíte roda com `FLEX_FORCE_ASYNC=1` para provar equivalência.

O risco reconhecido é manutenção (duas implementações divergindo); as três mitigações estão na RFC-051 §3.4.

---

## 4. Transpiler: Generics Nativos do Go

| Construção FlexLang | Go emitido | Observação |
|---|---|---|
| `struct Page<T>` | `type Page[T any] struct` | generics reais (Go ≥ 1.18; CI usa 1.25) |
| `<T: Comparable>` | `[T Comparable]` | bound vira *constraint interface* |
| `dyn Shape` | `Shape` (interface) | já é referência em Go |
| `r.map(f)` | `Result_map(r, f)` | função livre — Go não aceita método genérico |
| `match` com guard | `if` encadeado sobre asserção | Go não aceita condição em `case` de type-switch |
| `match` como expressão | var temporária + `switch` | Go não tem `switch` como expressão |

Duas decisões de arquitetura merecem registro:

**Não usamos `any` + type assertion para generics.** Seria mais simples de emitir, mas anularia no modo de produção a garantia que a release entrega no de desenvolvimento, e adicionaria boxing em caminho quente. O modo compilado não pode ser o mais fraco dos dois.

**A nominalidade dos traits é garantida pelo checker, não pelo Go.** Go satisfaz interfaces estruturalmente; a FlexLang exige `impl Trait for Struct` explícito. Não há divergência observável porque o checker rejeita o programa antes do codegen — o modo compilado nunca vê um programa que o interpretado recusaria. É uma propriedade do pipeline, e está registrada aqui porque depende de o checker rodar sempre antes (ADR-001).

---

## 5. Limitações Conhecidas Introduzidas por Esta Release

Registradas explicitamente para não virarem surpresa:

| # | Limitação | Origem | Revisão prevista |
|---|---|---|---|
| 1 | Método genérico adicional em `impl` (`func map<U>` dentro de `impl<T>`) não é permitido | Go não aceita parâmetro de tipo em método | quando/se Go permitir |
| 2 | `pub` não é reforçado pelo Go gerado (tudo em `package main`) | estratégia de arquivo único da RFC-006 | v0.6, com múltiplos pacotes |
| 3 | Traits com `Self` por valor ou método genérico não podem virar `dyn` | *object safety* (RFC-048 §3.4) | permanente por design |
| 4 | Guards não contam para exaustividade | checker não avalia condição arbitrária | permanente por design |
| 5 | Chamada indireta é sempre tratada como suspensiva | conservadorismo da análise de efeito | v0.6, com análise mais precisa |
| 6 | **Enums não usam generics nativos do Go** (`Result`/`Option` seguem com `any` + asserção) | uma definição Go única serve a todas as instanciações; migrar exigiria instanciar em cada uso | quando a eliminação dos casos especiais de `Result`/`Option` for retomada |
| 7 | **Campos de structs de módulos nativos não são verificados** | convenções próprias (campos opcionais, `Any`); checá-las mudaria o contrato de 25 módulos | sem previsão — decisão deliberada |

---

## 6. Impacto no Parity Gate

Toda construção nova precisa provar equivalência Node↔Go. As áreas de maior risco, por ordem:

1. **Despacho dinâmico** (`dyn Trait`) — resolução por `__structName` no Node vs. *itable* no Go, incluindo mutação através de `mut self`.
2. **Ordem de guards** — primeira correspondência no interpretador vs. `if` encadeado gerado.
3. **`match` como expressão** — valor do último `Expr` do bloco vs. variável temporária no Go.
4. **Combinadores** — método na superfície, função livre no Go.
5. **Bifurcação sync/async** — coberta pelo modo `FLEX_FORCE_ASYNC=1`, que roda a suíte inteira pelo caminho antigo.
