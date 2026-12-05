/**
 * RFC-051 §3.2 — Análise de efeito (`maySuspend`).
 *
 * Roda depois do checker (precisa dos tipos resolvidos para reconhecer o
 * receptor de uma chamada de método) e antes da execução. Marca cada
 * `FunctionDeclaration`/`LambdaExpr` com `maySuspend` e devolve o conjunto de
 * nós da AST cuja avaliação pode suspender. O interpretador usa as duas coisas
 * para escolher entre `evalSync` e `evalAsync` sem nenhuma verificação em
 * runtime no laço quente.
 *
 * Sementes suspensivas (RFC §3.2):
 *   - módulos nativos de I/O (`net/http` cliente e `Server.start`,
 *     `db/postgres`, `db/redis`, `mq/kafka`, `core/scheduler`, `std/fs`);
 *   - `Channel.send`/`recv`, `scope` e `spawn`.
 *
 * Propagação: ponto fixo sobre o grafo de chamadas. Chamada indireta (closure
 * passada como valor, `dyn Trait` ou alvo não resolvível) é sempre tratada como
 * suspensiva — o lado seguro.
 */

import type {
  CallExpr,
  EnumDeclaration,
  Expr,
  FunctionDeclaration,
  ImplDeclaration,
  LambdaExpr,
  Stmt,
  TraitDeclaration,
} from "./ast";
import type { ModuleGraph } from "./loader";
import type { FlexType } from "./checker";
import { registry } from "./modules/registry";
import { BUILTIN_TYPE_NAMES } from "./stdlib";

type TypeMapLike = Map<Expr, FlexType>;

/** Módulos nativos cujas operações podem suspender (I/O, timers, rede, disco). */
const SUSPENSIVE_MODULES = new Set<string>([
  "std/fs",
  "db/postgres",
  "db/redis",
  "mq/kafka",
  "mq/events",
  "core/scheduler",
  "core/resilience",
]);

/**
 * `net/http` é o único módulo parcialmente suspensivo: registrar rotas e
 * construir o servidor é síncrono; `Server.start` e todo o cliente fazem I/O.
 * Marcar o módulo inteiro faria qualquer handler que só responde virar
 * assíncrono sem necessidade.
 */
function classifyNativeCall(modulePath: string, typeName: string, methodName: string): boolean {
  if (modulePath === "net/http") {
    if (typeName === "Client") return true;
    if (typeName === "Server" && methodName === "start") return true;
    return false;
  }
  return SUSPENSIVE_MODULES.has(modulePath);
}

/** Métodos de coleção que executam o callback de forma síncrona durante a chamada. */
const ARRAY_SYNC_HOF = new Set(["map", "filter", "find", "for_each"]);
const ENUM_SYNC_HOF = new Set(["map", "map_err", "and_then", "filter", "unwrap_or_else"]);

/** Tipos de expressão que representam valores (não nós de tipagem). */
const VALUE_NODE_KINDS = new Set<string>([
  "VarDeclaration",
  "ConstDeclaration",
  "PrintStmt",
  "IfStmt",
  "ForStmt",
  "WhileStmt",
  "BlockStmt",
  "FunctionDeclaration",
  "ReturnStmt",
  "StructDeclaration",
  "ImplDeclaration",
  "EnumDeclaration",
  "MatchStmt",
  "ScopeStmt",
  "SpawnStmt",
  "TraitDeclaration",
  "ImportDeclaration",
  "BreakStmt",
  "ContinueStmt",
  "ExpressionStatement",
  "NumericLiteral",
  "BooleanLiteral",
  "StringLiteral",
  "StringInterpolationExpr",
  "Identifier",
  "BinaryExpr",
  "LogicalExpr",
  "UnaryExpr",
  "CallExpr",
  "StructExpr",
  "MemberExpr",
  "ArrayLiteral",
  "IndexExpr",
  "TryExpr",
  "AssignmentExpr",
  "LambdaExpr",
  "MapLiteral",
  "RangeExpr",
  "CatchExpr",
  "MatchExpr",
]);

interface FunctionUnit {
  name: string;
  decl: FunctionDeclaration | LambdaExpr;
  isLambda: boolean;
  maySuspend: boolean;
  intrinsic: boolean;
  callees: Set<FunctionUnit>;
}

export interface EffectAnalysisResult {
  /** Nós cuja avaliação pode suspender (contêm chama suspensiva, `scope` ou `spawn`). */
  suspendingNodes: WeakSet<object>;
  totalFunctions: number;
  suspendingFunctions: number;
}

/** Índice global tipo nativo -> módulos que o declaram. Construído a partir do registry. */
const nativeTypeModules = new Map<string, Set<string>>();
/** Funções livres exportadas por módulos nativos (hoje só `crypto`, todas puras). */
const nativeFreeFunctions = new Set<string>();
{
  for (const mod of registry.all()) {
    for (const type of mod.types) {
      const paths = nativeTypeModules.get(type.name) ?? new Set<string>();
      paths.add(mod.path);
      nativeTypeModules.set(type.name, paths);
    }
    for (const fn of mod.functions ?? []) {
      nativeFreeFunctions.add(fn.name);
    }
  }
}

/** Reconhece se `name` é um tipo nativo (chamada estática sem tipo inferido). */
function nativeTypesFor(name: string): Set<string> | undefined {
  return nativeTypeModules.get(name);
}

interface ResolvedCall {
  /** A própria chamada suspende, independentemente dos alvos resolvidos. */
  intrinsic: boolean;
  /** Funções que a chamada pode invocar sincronamente. */
  callees: FunctionUnit[];
}

class EffectAnalyzer {
  private freeFunctions = new Map<string, FunctionUnit[]>();
  private methodsByStruct = new Map<string, Map<string, FunctionUnit[]>>();
  private methodsByName = new Map<string, FunctionUnit[]>();
  private traitMethods = new Set<string>();
  private enums = new Set<string>(BUILTIN_TYPE_NAMES);
  private lambdaUnits = new Map<LambdaExpr, FunctionUnit>();
  private units: FunctionUnit[] = [];
  private queue: FunctionUnit[] = [];
  private suspendingNodes = new WeakSet<object>();

  constructor(private types?: TypeMapLike) {}

  run(program: Stmt[] | ModuleGraph): EffectAnalysisResult {
    const topLevel = this.collectTopLevel(program);

    // Passo 1: registrar todas as funções nomeadas antes de resolver chamadas.
    for (const stmt of topLevel) this.registerDeclaration(stmt);

    // Passo 2: descobrir lambdas no topo (fora de funções nomeadas).
    for (const stmt of topLevel) this.discoverTopLevelLambdas(stmt);

    // Passo 3: coletar arestas e sementes de cada unidade (inclui lambdas novas).
    for (let i = 0; i < this.queue.length; i++) {
      this.collectEffects(this.queue[i]!);
    }

    // Passo 4: ponto fixo sobre o grafo de chamadas.
    this.propagateFixedPoint();

    // Passo 5: anotar a AST.
    for (const unit of this.units) {
      unit.decl.maySuspend = unit.maySuspend;
    }

    // Passo 6: marcar os nós que podem suspender (consumido por evalAsync).
    for (const unit of this.units) this.markSuspending(unit.decl.body);
    for (const stmt of topLevel) {
      if (this.isDeclaration(stmt)) continue;
      this.markSuspending(stmt);
    }

    let suspendingFunctions = 0;
    for (const unit of this.units) if (unit.maySuspend) suspendingFunctions++;

    return {
      suspendingNodes: this.suspendingNodes,
      totalFunctions: this.units.length,
      suspendingFunctions,
    };
  }

  private collectTopLevel(program: Stmt[] | ModuleGraph): Stmt[] {
    if (Array.isArray(program)) return program;
    const stmts: Stmt[] = [];
    for (const filePath of program.order) {
      const file = program.files.get(filePath);
      if (file) stmts.push(...file.ast);
    }
    return stmts;
  }

  private isDeclaration(stmt: Stmt): boolean {
    return (
      stmt.kind === "FunctionDeclaration" ||
      stmt.kind === "ImplDeclaration" ||
      stmt.kind === "TraitDeclaration" ||
      stmt.kind === "StructDeclaration" ||
      stmt.kind === "EnumDeclaration"
    );
  }

  private newUnit(name: string, decl: FunctionDeclaration | LambdaExpr, isLambda: boolean): FunctionUnit {
    return {
      name,
      decl,
      isLambda,
      maySuspend: false,
      intrinsic: false,
      callees: new Set(),
    };
  }

  private registerDeclaration(stmt: Stmt): void {
    if (stmt.kind === "FunctionDeclaration") {
      const unit = this.newUnit(stmt.name, stmt, false);
      this.units.push(unit);
      this.queue.push(unit);
      const list = this.freeFunctions.get(stmt.name) ?? [];
      list.push(unit);
      this.freeFunctions.set(stmt.name, list);
      return;
    }
    if (stmt.kind === "ImplDeclaration") {
      for (const method of stmt.methods) {
        const unit = this.newUnit(`${stmt.structName}.${method.name}`, method, false);
        this.units.push(unit);
        this.queue.push(unit);

        const byStruct = this.methodsByStruct.get(stmt.structName) ?? new Map<string, FunctionUnit[]>();
        const methodList = byStruct.get(method.name) ?? [];
        methodList.push(unit);
        byStruct.set(method.name, methodList);
        this.methodsByStruct.set(stmt.structName, byStruct);

        const byName = this.methodsByName.get(method.name) ?? [];
        byName.push(unit);
        this.methodsByName.set(method.name, byName);
      }
      return;
    }
    if (stmt.kind === "TraitDeclaration") {
      const trait = stmt as TraitDeclaration;
      for (const method of trait.methods) this.traitMethods.add(method.name);
      return;
    }
    if (stmt.kind === "EnumDeclaration") {
      this.enums.add((stmt as EnumDeclaration).name);
    }
  }

  private getLambdaUnit(lambda: LambdaExpr): FunctionUnit {
    const existing = this.lambdaUnits.get(lambda);
    if (existing) return existing;

    const line = lambda.span?.line ?? 0;
    const unit = this.newUnit(`__lambda@${line}`, lambda, true);
    this.lambdaUnits.set(lambda, unit);
    this.units.push(unit);
    this.queue.push(unit);
    return unit;
  }

  private discoverTopLevelLambdas(stmt: Stmt): void {
    if (this.isDeclaration(stmt)) return;
    walkAst(stmt, (node) => {
      if (node.kind === "LambdaExpr") {
        this.getLambdaUnit(node as LambdaExpr);
        return false;
      }
      return true;
    });
  }

  /** Percorre o corpo de uma unidade coletando chamadas diretas e lambdas. */
  private collectEffects(unit: FunctionUnit): void {
    walkAst(unit.decl.body, (node) => {
      if (node.kind === "LambdaExpr") {
        this.getLambdaUnit(node as LambdaExpr);
        return false; // o corpo da lambda é analisado como unidade própria
      }
      if (node.kind === "ScopeStmt" || node.kind === "SpawnStmt") {
        unit.intrinsic = true;
        return true;
      }
      if (node.kind === "CallExpr") {
        const resolved = this.resolveCall(node as CallExpr);
        if (resolved.intrinsic) unit.intrinsic = true;
        for (const callee of resolved.callees) unit.callees.add(callee);
      }
      return true;
    });
  }

  private propagateFixedPoint(): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const unit of this.units) {
        if (unit.maySuspend) continue;
        if (unit.intrinsic || [...unit.callees].some((callee) => callee.maySuspend)) {
          unit.maySuspend = true;
          changed = true;
        }
      }
    }
  }

  /**
   * Unidades que representam uma função passada como valor. Usado nos métodos
   * de coleção que executam o callback durante a própria chamada.
   */
  private functionValueUnits(arg: Expr): { units: FunctionUnit[]; unknown: boolean } {
    if (arg.kind === "LambdaExpr") {
      return { units: [this.getLambdaUnit(arg)], unknown: false };
    }
    if (arg.kind === "Identifier") {
      const resolved = this.freeFunctions.get(arg.symbol);
      if (resolved && resolved.length > 0) return { units: resolved, unknown: false };
      if (nativeFreeFunctions.has(arg.symbol)) return { units: [], unknown: false };
      return { units: [], unknown: true };
    }
    return { units: [], unknown: true };
  }

  private methodUnitsFor(structName: string | undefined, prop: string): FunctionUnit[] | undefined {
    if (structName) {
      const byStruct = this.methodsByStruct.get(structName);
      const found = byStruct?.get(prop);
      if (found && found.length > 0) return found;
    }
    return undefined;
  }

  private resolveCall(call: CallExpr): ResolvedCall {
    const caller = call.caller;

    // Chamada direta por nome: função do usuário, builtin puro ou indireta.
    if (caller.kind === "Identifier") {
      const name = caller.symbol;
      if (name === "parse_int" || name === "parse_float") {
        return { intrinsic: false, callees: [] };
      }
      const resolved = this.freeFunctions.get(name);
      if (resolved && resolved.length > 0) {
        return { intrinsic: false, callees: resolved };
      }
      if (nativeFreeFunctions.has(name)) {
        return { intrinsic: false, callees: [] };
      }
      // Parâmetro/closure chamado como função: alvo não resolvível -> suspensivo.
      return { intrinsic: true, callees: [] };
    }

    // Lambda invocada imediatamente: o alvo é resolvível.
    if (caller.kind === "LambdaExpr") {
      return { intrinsic: false, callees: [this.getLambdaUnit(caller)] };
    }

    if (caller.kind !== "MemberExpr") {
      // Chamada sobre o resultado de outra expressão: conservador.
      return { intrinsic: true, callees: [] };
    }

    const object = caller.object;
    const prop = caller.property;

    // Construção de variante de enum: `Result.Ok(x)`, `Color.Red`.
    if (object.kind === "Identifier" && this.enums.has(object.symbol)) {
      return { intrinsic: false, callees: [] };
    }

    // Primitivos da linguagem que não são módulos nativos.
    if (object.kind === "Identifier") {
      if (object.symbol === "Channel" && prop === "new") return { intrinsic: false, callees: [] };
      if (object.symbol === "HashMap") return { intrinsic: false, callees: [] };
    }

    const objectType = this.types?.get(object);

    // `dyn Trait` (RFC-048): despacho em runtime, sempre conservador.
    if (objectType?.kind === "Dyn") {
      return { intrinsic: true, callees: [] };
    }

    if (objectType?.kind === "Struct") {
      const structName = objectType.name;
      if (structName === "Channel") {
        return { intrinsic: prop === "send" || prop === "recv", callees: [] };
      }
      const modulePaths = nativeTypesFor(structName);
      if (modulePaths) {
        let suspends = false;
        for (const path of modulePaths) {
          if (classifyNativeCall(path, structName, prop)) suspends = true;
        }
        return { intrinsic: suspends, callees: [] };
      }
      const methodUnits = this.methodUnitsFor(structName, prop);
      if (methodUnits) return { intrinsic: false, callees: methodUnits };
      // Tipo do usuário sem `impl` correspondente: alvo desconhecido.
      return { intrinsic: true, callees: [] };
    }

    if (objectType?.kind === "Enum") {
      const hof = ENUM_SYNC_HOF.has(prop);
      if (!hof) return { intrinsic: false, callees: [] };
      return this.hofCall(call);
    }

    if (objectType?.kind === "Array") {
      const hof = ARRAY_SYNC_HOF.has(prop);
      if (!hof) return { intrinsic: false, callees: [] };
      return this.hofCall(call);
    }

    if (
      objectType?.kind === "Int" ||
      objectType?.kind === "Float" ||
      objectType?.kind === "Bool" ||
      objectType?.kind === "String" ||
      objectType?.kind === "HashMap" ||
      objectType?.kind === "Map" ||
      objectType?.kind === "Void"
    ) {
      return { intrinsic: false, callees: [] };
    }

    // Chamada estática de módulo nativo (`Server.new`, `Pool.connect`, ...).
    // O checker resolve o lado esquerdo sem registrar tipo, então identificamos
    // pelo próprio nome do tipo.
    if (object.kind === "Identifier") {
      const modulePaths = nativeTypesFor(object.symbol);
      if (modulePaths) {
        let suspends = false;
        for (const path of modulePaths) {
          if (classifyNativeCall(path, object.symbol, prop)) suspends = true;
        }
        return { intrinsic: suspends, callees: [] };
      }
    }

    // Fallback por nome do método.
    if (prop === "send" || prop === "recv") {
      return { intrinsic: true, callees: [] };
    }
    if (this.traitMethods.has(prop)) {
      // Pode ser um objeto-trait cujo receptor não conseguimos inferir.
      return { intrinsic: true, callees: [] };
    }
    const namedMethods = this.methodsByName.get(prop);
    if (namedMethods && namedMethods.length > 0) {
      return { intrinsic: false, callees: namedMethods };
    }

    // Alvo não resolvível estaticamente.
    return { intrinsic: true, callees: [] };
  }

  private hofCall(call: CallExpr): ResolvedCall {
    const callees: FunctionUnit[] = [];
    let unknown = false;
    for (const arg of call.args) {
      const value = this.functionValueUnits(arg);
      if (value.unknown) unknown = true;
      callees.push(...value.units);
    }
    return { intrinsic: unknown, callees };
  }

  private callSuspends(call: CallExpr): boolean {
    const resolved = this.resolveCall(call);
    if (resolved.intrinsic) return true;
    return resolved.callees.some((callee) => callee.maySuspend);
  }

  /** Marca todos os nós de uma subárvore como suspensivos (corpo de `spawn`). */
  private markAllSuspending(value: unknown): void {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) this.markAllSuspending(item);
      return;
    }
    const node = value as { kind?: unknown };
    if (typeof node.kind === "string" && VALUE_NODE_KINDS.has(node.kind)) {
      this.suspendingNodes.add(value as object);
    }
    for (const key of Object.keys(value)) {
      if (key === "span") continue;
      const child = (value as Record<string, unknown>)[key];
      if (child && typeof child === "object") this.markAllSuspending(child);
    }
  }

  /**
   * Marca `node` e todos os ancestrais que contêm uma suspensão. Lambdas são
   * fronteiras: avaliar a expressão da lambda não executa o corpo.
   */
  private markSuspending(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      let any = false;
      for (const item of value) {
        if (this.markSuspending(item)) any = true;
      }
      return any;
    }

    const node = value as { kind?: unknown };
    if (typeof node.kind === "string" && VALUE_NODE_KINDS.has(node.kind)) {
      if (node.kind === "LambdaExpr") return false;

      let suspends = false;
      if (node.kind === "ScopeStmt" || node.kind === "SpawnStmt") suspends = true;
      else if (node.kind === "CallExpr") suspends = this.callSuspends(node as CallExpr);

      // `spawn` preserva a semântica de tarefa: o corpo inteiro roda pelo
      // caminho assíncrono, mesmo que puro, para não executar de forma
      // sequencial síncrona onde antes havia um ponto de suspensão.
      if (node.kind === "SpawnStmt") {
        const body = (value as { body?: unknown }).body;
        this.markAllSuspending(body);
      }

      for (const key of Object.keys(value)) {
        if (key === "span" || key === "kind") continue;
        const child = (value as Record<string, unknown>)[key];
        if (this.markSuspending(child)) suspends = true;
      }
      if (suspends) this.suspendingNodes.add(value as object);
      return suspends;
    }

    // Contêiner sem `kind` (MatchArm, Parameter, ...): desce nos filhos.
    let any = false;
    for (const key of Object.keys(value)) {
      if (key === "span") continue;
      const child = (value as Record<string, unknown>)[key];
      if (this.markSuspending(child)) any = true;
    }
    return any;
  }
}

/**
 * Percorre a AST (incluindo contêineres sem `kind`, como `MatchArm`) chamando
 * `visit` em cada nó reconhecido. Retornar `false` poda a subárvore.
 */
function walkAst(value: unknown, visit: (node: { kind: string }) => boolean | void): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, visit);
    return;
  }

  const node = value as { kind?: unknown };
  if (typeof node.kind === "string" && VALUE_NODE_KINDS.has(node.kind)) {
    const descend = visit(node as { kind: string });
    if (descend === false) return;
  }

  for (const key of Object.keys(value)) {
    if (key === "span" || key === "kind") continue;
    const child = (value as Record<string, unknown>)[key];
    if (child && typeof child === "object") walkAst(child, visit);
  }
}

/**
 * Ponto de entrada do passe. Idempotente: pode ser chamado mais de uma vez sobre
 * a mesma AST (recalcula e reanota).
 */
export function analyzeEffects(program: Stmt[] | ModuleGraph, types?: TypeMapLike): EffectAnalysisResult {
  return new EffectAnalyzer(types).run(program);
}
