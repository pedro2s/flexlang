# RFC-054 — `flex fmt`, `flex check` e `flex fix` na CLI

> **Status:** Draft · **Prioridade:** P2 · **Depende de:** RFC-053 (`flex fix --visibility`)
> **Toca:** `src/cli.ts`, `src/formatter/` (extraído de `editors/vscode`), `.github/workflows/ci.yml`

---

## 1. Motivação

### 1.1 O formatador existe, mas só dentro do editor

`editors/vscode/src/formatter/formatter.ts` está implementado e funcionando. A CLI expõe apenas `init`, `run`, `build` e `test` — não há `fmt`.

Consequências concretas:
- **O CI não consegue verificar formatação.** O repositório não tem gate de estilo, e cada PR pode chegar em um formato diferente.
- **Quem não usa VSCode não formata.** Neovim, Zed, JetBrains, `vim` em servidor — nenhum tem acesso ao formatador da linguagem.
- **O `flex fmt` está prometido desde a RFC-007** (v0.1), marcado P1 e nunca entregue. A lógica já existe; falta apenas o ponto de entrada.

Formatador que vive só no editor é preferência de configuração pessoal. Formatador na CLI é garantia do projeto — a diferença entre "o time tende a formatar" e "código mal formatado não entra".

### 1.2 Não há como validar sem executar

Para saber se um projeto compila, é preciso `flex run` (que executa) ou `flex build` (que exige Go instalado e gera binário). Falta o meio-termo: **validar sem executar e sem produzir artefato** — que é o que um hook de pre-commit e um job rápido de CI precisam.

---

## 2. Não-objetivos

- **Reescrever o formatador.** A lógica de `editors/vscode/src/formatter/` é extraída e reaproveitada, não reimplementada. Duas implementações divergiriam, e o resultado seria pior que nenhuma.
- **Formatação configurável** (`.flexfmt.toml`). Mantida a decisão da RFC-007: um estilo só, sem opções. É o que evita o debate de estilo se reinstalar em cada projeto.
- **Linter de estilo** (nomenclatura, complexidade). Formatação é objetiva; regras de lint pedem sistema de severidade e supressão, que a linguagem não tem (RFC-014 §3.7).

---

## 3. Design

### 3.1 `flex fmt`

```bash
flex fmt                    # formata todo *.flex a partir do diretório atual
flex fmt src/               # limita a um diretório
flex fmt --check            # não escreve; sai com 1 se algo estiver desformatado
flex fmt --stdin            # lê stdin, escreve stdout (para integração de editor)
```

- **Determinístico e idempotente:** formatar duas vezes produz o mesmo resultado. Testado, não presumido — é a propriedade que torna o `--check` confiável.
- **`--check` é o modo de CI:** imprime a lista de arquivos fora do padrão e o diff, sem alterar nada.
- **Só reformata o que parseia.** Arquivo com erro de sintaxe é reportado e deixado intacto — um formatador que "conserta" código quebrado destrói trabalho.

### 3.2 `flex check`

```bash
flex check                  # entry do flex.toml
flex check src/main.flex
```

Roda o pipeline completo **até o checker** — carrega o grafo de módulos (RFC-006), resolve imports, verifica tipos, mutabilidade, exaustividade e visibilidade (RFC-053) — e **para antes de executar ou gerar código**. Sem Go instalado, sem binário, sem efeito colateral.

É o comando certo para: hook de pre-commit, gate rápido de CI, e verificação em servidor sem toolchain Go.

### 3.3 `flex fix`

```bash
flex fix --visibility       # migração da RFC-053 §5
```

Correções automáticas de migração. Na v0.5 há uma só (`--visibility`), mas o comando nasce com espaço para as próximas — toda mudança breaking futura de `0.x` deveria vir acompanhada do seu `fix`, e não de uma nota de release pedindo trabalho manual.

Regras: idempotente, altera apenas o necessário, e o diff é revisável no controle de versão.

### 3.4 Extração do formatador

`editors/vscode/src/formatter/` migra para `src/formatter/` no núcleo do compilador, e a extensão passa a **consumir** o mesmo módulo. Isso garante, por construção, que editor e CI concordam sobre o que é código formatado — se divergissem, o `--check` do CI reprovaria código que o editor acabou de formatar, que é o pior desfecho possível.

### 3.5 Integração com o CI

Um job `lint`, paralelo ao `test`:

```yaml
- run: npx flex fmt --check
- run: npx flex check
```

Rápido (não compila Go, não executa), roda em todo PR.

---

## 4. Plano de Testes

1. **Idempotência**: formatar duas vezes cada arquivo de `tests/` e `examples/` produz saída idêntica na segunda passada.
2. **`--check`**: sai com 0 em código formatado, 1 em desformatado, sem escrever em disco (verificado por mtime).
3. **Sintaxe inválida**: `flex fmt` reporta e não altera o arquivo.
4. **Paridade editor/CLI**: o mesmo arquivo formatado pela extensão e pela CLI produz bytes idênticos — a regressão que o §3.4 previne.
5. **`flex check`**: detecta erro de tipo, de visibilidade e de import sem executar o programa; funciona com Go ausente do PATH (verificado com `PATH` limpo).
6. **`flex fix --visibility`**: coberto pela RFC-053 §6.

---

## 5. Critério de Aceite

- [ ] `flex fmt`, `flex fmt --check`, `flex fmt --stdin` funcionando; determinístico e idempotente.
- [ ] `flex check` valida sem executar e sem exigir Go.
- [ ] `flex fix --visibility` entrega a migração da RFC-053.
- [ ] Formatador único, compartilhado entre CLI e extensão.
- [ ] Job de CI verificando formatação e checagem em todo PR.
- [ ] Repositório inteiro (`tests/`, `examples/`, `src/`) passa em `flex fmt --check`.

---

## 6. Alternativas Consideradas

- **Manter o formatador só na extensão** — descartada (§1.1): exclui outros editores e impede gate de CI.
- **Formatação configurável** — descartada (§2): reinstala o debate de estilo que a decisão original da RFC-007 eliminou.
- **`flex build --check-only` em vez de `flex check`** — descartada: `build` implica Go instalado e artefato gerado; o valor do comando está justamente em não exigir nenhum dos dois.
- **Duplicar a lógica do formatador na CLI** — descartada (§3.4): duas implementações divergem, e a divergência aparece como CI reprovando o que o editor formatou.
