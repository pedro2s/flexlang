# RFC-053 — Visibilidade de Módulo (`pub`)

> **Status:** Draft · **Prioridade:** P1 · **Depende de:** RFC-006 (módulos locais)
> **Toca:** `src/lexer.ts`, `src/parser.ts`, `src/ast.ts`, `src/checker.ts`, `src/loader.ts`, `src/transpiler.ts`, `src/cli.ts` (migração)
> **Breaking change:** inverte o padrão de visibilidade (mitigado por migração automática, §5)

---

## 1. Motivação

A RFC-006 estabeleceu, explicitamente como decisão temporária, que **toda declaração top-level é exportável** — não existe `pub`, nem privado. Verificado: `grep` por `isPublic`/`Pub` em `src/ast.ts` e `src/parser.ts` retorna zero.

À época a decisão era correta: adiar encapsulamento para não bloquear a v0.1. Duas coisas mudaram desde então:

1. **A base de código cresceu.** O `examples/10_flexbank_distributed` tem três microsserviços com camadas de domínio, adaptadores e utilitários. Sem fronteira, cada função auxiliar de um repositório é indistinguível da API que o serviço quer expor.
2. **A v0.5 introduz abstrações que só fazem sentido com fronteira.** Uma porta (`trait Repository<T>`, RFC-048) é pública **por definição**; o adaptador que a implementa é detalhe interno **por definição**. Sem `pub`, os dois têm o mesmo status e a arquitetura hexagonal vira convenção de nomenclatura, não regra verificada.

O custo de não ter encapsulamento não aparece no dia em que se escreve o código — aparece na primeira refatoração, quando não há como saber se uma função é usada fora do módulo.

---

## 2. Não-objetivos

- **Granularidade além de público/privado** (`pub(crate)`, `pub(super)` do Rust). Dois níveis cobrem a necessidade de projeto de aplicação; níveis intermediários só se justificam com um sistema de pacotes, que é v0.6.
- **Campos privados de struct.** Esta RFC trata visibilidade **entre arquivos**; encapsulamento de campo dentro do mesmo módulo é RFC própria.
- **Reexportação** (`pub use`). Sem gerenciador de pacotes, o caso de uso ainda não existe.

---

## 3. Design

### 3.1 Privado por padrão

```flexlang
// domain/account.flex
pub struct Account { id: String, balance: Decimal }     // API do módulo
pub trait Repository { ... }                            // porta: pública

func normalizar_id(raw: String) -> String { ... }        // detalhe interno: privado
struct CacheEntry { ... }                                // idem
```

`pub` é aplicável a `struct`, `enum`, `trait`, `func`, `const` e `impl` de trait. Importar um símbolo não-`pub` de outro arquivo é erro de compilação, com span no `import` e mensagem indicando a declaração e o que falta:

```
error[E4003]: `normalizar_id` não é público em `domain/account.flex`
 --> services/transfer.flex:2:10
  |
2 | import { normalizar_id } from "../domain/account";
  |          ^^^^^^^^^^^^^ declarado sem `pub` em domain/account.flex:14
  |
help: adicione `pub` à declaração, ou mova a função para este módulo
```

**Por que privado por padrão, e não público por padrão com `priv`:** o padrão precisa ser o mais seguro, porque é o que acontece quando ninguém decide. Público por padrão faz toda função auxiliar virar contrato acidental — e contratos acidentais só são descobertos quando quebram. Exportar deve ser um ato deliberado; é a mesma lógica de `let` ser imutável até que alguém escreva `mut`, coerência que a linguagem já estabeleceu.

### 3.2 Alcance da regra

A visibilidade é verificada **entre arquivos**. Dentro do mesmo arquivo, tudo é acessível — módulo é a unidade de encapsulamento, e proteger uma declaração de outra no mesmo arquivo seria cerimônia sem ganho.

`impl` de um trait público para uma struct pública é público; a implementação de trait é parte do contrato, e exigir `pub impl` seria redundante com a visibilidade dos dois tipos envolvidos.

### 3.3 Interação com `dyn Trait` (RFC-048)

Um caso que precisa ser recusado explicitamente: função **pública** cuja assinatura menciona tipo **privado**.

```flexlang
struct InternalConfig { ... }             // privado
pub func configurar(c: InternalConfig)    // ERRO: vaza tipo privado em API pública
```

Sem essa regra, o chamador externo veria a função mas não conseguiria nomear o argumento — API pública inutilizável. O checker rejeita com mensagem apontando qual tipo precisa de `pub` (o problema clássico de "private type in public interface").

---

## 4. Execução

**Checker.** Ao resolver um `import`, consulta a visibilidade do símbolo no arquivo de origem — informação que o `loader.ts` já coleta ao montar o grafo (`SourceFile.declarations`). É uma checagem adicional no ponto onde a resolução já acontece, não um passe novo.

**Interpretador.** Nenhuma mudança: a visibilidade é integralmente estática. Um programa que passa no checker tem exatamente o mesmo comportamento de antes.

**Transpiler Go.** Aqui há uma armadilha de paridade. Go define visibilidade por **capitalização do identificador** (`Account` exportado, `account` não), enquanto a FlexLang usa `pub`. Como o codegen emite **tudo em um único `package main`** (decisão da RFC-006 §"Impacto no Transpiler"), a visibilidade do Go é irrelevante em runtime: dentro do mesmo pacote, tudo é acessível.

A consequência precisa estar registrada: **a garantia de encapsulamento é do checker da FlexLang, não do Go gerado**. Isso é aceitável porque o Go gerado nunca é editado à mão — mas deixa de ser aceitável no dia em que a compilação passar a emitir múltiplos pacotes. Quando isso acontecer (candidato à v0.6, junto com compilação incremental), `pub` deve passar a governar a capitalização emitida.

---

## 5. Migração (o custo do breaking change)

Toda base de código existente assume exportação implícita. Sem mitigação, esta RFC quebraria todos os projetos multi-arquivo — incluindo os `examples/` do próprio repositório.

**`flex fix --visibility`** (entregue junto, na RFC-054): analisa o grafo de módulos, identifica cada símbolo que é importado por outro arquivo, e insere `pub` exatamente nessas declarações. O resultado é o mínimo de superfície pública que mantém o projeto compilando — que é justamente o estado desejado.

O comando é idempotente e o diff é revisável: a migração fica visível no controle de versão, e o desenvolvedor pode reduzir ainda mais a superfície manualmente depois.

Os `examples/` do repositório são migrados por esse mesmo comando, servindo de validação de que ele funciona em código real.

---

## 6. Plano de Testes

1. **Golden**: importar símbolo `pub` (sucesso) e não-`pub` (erro com span e mensagem do §3.1); acesso dentro do mesmo arquivo sem `pub` (permitido).
2. **Negativos**: tipo privado em assinatura pública (§3.3); `pub` em declaração não top-level.
3. **Migração**: projeto multi-arquivo pré-`pub` → `flex fix --visibility` → compila; rodar o comando duas vezes não altera o resultado (idempotência); nenhum símbolo não importado recebe `pub` (superfície mínima).
4. **Parity Gate**: todos os `examples/` migrados continuam produzindo saída idêntica nos dois modos — a prova de que a migração não alterou comportamento.
5. **Regressão**: projeto de arquivo único não é afetado.

---

## 7. Critério de Aceite

- [ ] `pub` aplicável a `struct`, `enum`, `trait`, `func`, `const`; privado por padrão.
- [ ] Import de símbolo privado é erro com span e sugestão.
- [ ] Tipo privado em assinatura pública é erro.
- [ ] `flex fix --visibility` migra os `examples/` do repositório, com diff revisável e idempotente.
- [ ] Parity Gate verde após migração.
- [ ] Limitação do §4 (encapsulamento não reforçado pelo Go em `package main`) registrada no `architecture_overview`.

---

## 8. Alternativas Consideradas

- **Público por padrão com `priv`** — descartada (§3.1): o padrão seguro deve ser o que acontece sem decisão; contrato acidental é a pior classe de acoplamento.
- **`pub(crate)`/`pub(super)`** — descartada (§2): granularidade sem sistema de pacotes que a justifique.
- **Adiar para a v0.6, junto com `flex mod`** — descartada: pacotes publicados sem encapsulamento congelam superfície pública excessiva para sempre; `pub` precisa **anteceder** o gerenciador de pacotes, não acompanhá-lo (PRD §5).
- **Emitir múltiplos pacotes Go para reforçar visibilidade no codegen** — descartada nesta release (§4): muda a estratégia de compilação inteira; fica para quando houver compilação incremental.
