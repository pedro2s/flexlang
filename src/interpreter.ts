import type { Stmt, Expr, FunctionDeclaration, MatchExpr, MatchArm } from "./ast";
import {
  builtinEnums,
  isBuiltinType,
  isSuccessVariant,
  optionSome,
  optionNone,
  resultOk,
  resultErr,
} from "./stdlib";
import { registry } from "./modules/registry";
import { NATIVE_TAG, isNativeObject, modulePath, nativeMethod } from "./modules/types";
import { type ModuleGraph, isLocalModule } from "./loader";
import { TypeChecker, type TypeMap } from "./checker";
import { FlexError } from "./diagnostics";
import type { EnumVariantValue } from "./stdlib";
import { analyzeEffects } from "./effect_analysis";
import { Environment } from "./environment";
import { resolveScope } from "./resolver";


class ReturnException {
  constructor(public value: any) {}
}

class BreakException {}

class ContinueException {}

class FlexFunction {
  constructor(
    public declaration: FunctionDeclaration,
    public closure: Environment,
  ) {}
}

/** Canal síncrono. Primitivo da linguagem: existe sem import, como `scope`/`spawn`. */
class FlexChannel {
  readonly [NATIVE_TAG] = "Channel";
  private queue: any[] = [];
  private receivers: ((val: any) => void)[] = [];

  public async send(val: any): Promise<void> {
    if (this.receivers.length > 0) {
      const resolve = this.receivers.shift()!;
      resolve(val);
      return;
    }
    
    // Como é um channel capacity=0 (síncrono), temos que aguardar alguém ler!
    return new Promise((resolve) => {
      this.queue.push({ val, resolveSend: resolve });
    });
  }

  public async recv(): Promise<any> {
    if (this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.resolveSend();
      return item.val;
    }
    
    return new Promise((resolve) => {
      this.receivers.push(resolve);
    });
  }
}

export class Interpreter {
  // Ambiente para armazenar variáveis na memória
  private globalEnv = new Environment();
  private types: TypeMap = new Map();

  /**
   * RFC-051 §3: `FLEX_FORCE_ASYNC=1` desliga a delegação para `evalSync` e roda
   * tudo pelo avaliador assíncrono — o teste de equivalência da bifurcação.
   */
  private forceAsync: boolean;
  /** Nós cuja avaliação pode suspender, marcados pela análise de efeito. */
  private suspendingNodes = new WeakSet<object>();

  // Avaliadores síncronos gerados a partir do mesmo corpo dos assíncronos
  // (ver `buildSyncEvaluators`). São funções comuns, sem Promise nem async.
  private evalSyncStmt!: (stmt: Stmt, env: Environment) => void;
  private evalSyncExpr!: (expr: Expr, env: Environment) => any;
  private evalSyncMatchExpr!: (expr: MatchExpr, env: Environment) => any;
  private evalSyncArmBodyValue!: (arm: MatchArm, env: Environment) => any;
  private evalSyncCallEnumMethod!: (
    value: EnumVariantValue,
    expr: Extract<Expr, { kind: "CallExpr" }>,
    env: Environment,
  ) => any;

  constructor(
    private stdout: (msg: string) => void = console.log,
    types?: TypeMap,
  ) {
    this.forceAsync = process.env.FLEX_FORCE_ASYNC === "1";
    if (types) this.types = types;
    // Result e Option existem em todo programa, sem declaração (RFC-002).
    for (const builtin of builtinEnums()) {
      this.globalEnv.define(builtin.name, builtin);
    }

    const sync = getSyncEvaluators();
    this.evalSyncStmt = sync.stmt;
    this.evalSyncExpr = sync.expr;
    this.evalSyncMatchExpr = sync.matchExpr;
    this.evalSyncArmBodyValue = sync.armBodyValue;
    this.evalSyncCallEnumMethod = sync.callEnumMethod;
  }

  public async run(program: Stmt[] | ModuleGraph, types?: TypeMap) {
    // Passe de Resolução Estática de Escopo (RFC-051 §4): roda entre a
    // checagem e a execução, anotando cada Identifier com (depth, slot)
    // e cada bloco/função com `slotCount`.
    resolveScope(program);

    if (types) {
      this.types = types;
    } else if (this.types.size === 0) {
      try {
        const checker = new TypeChecker();
        this.types = checker.check(program);
      } catch {
        // Se a checagem estática falhar, prossegue sem type map
      }
    }

    // RFC-051 §3.2: análise de efeito depois do checker, antes da execução.
    // Anota `maySuspend` e decide, por nó, qual avaliador usar.
    this.suspendingNodes = analyzeEffects(program, this.types).suspendingNodes;

    if (Array.isArray(program)) {
      for (const stmt of program) {
        await this.evalAsyncStmt(stmt, this.globalEnv);
      }
    } else {
      for (const filePath of program.order) {
        const sourceFile = program.files.get(filePath)!;
        for (const stmt of sourceFile.ast) {
          await this.evalAsyncStmt(stmt, this.globalEnv);
        }
      }
    }
  }

  public getGlobal(name: string): any {
    return this.globalEnv.has(name) ? this.globalEnv.get(name) : undefined;
  }

  /**
   * Executa uma função FlexLang com argumentos já avaliados. É por aqui que um
   * módulo nativo chama de volta o código do usuário (ex: o handler de uma rota
   * HTTP), sem precisar do ambiente interno do interpretador.
   */
  public async callFunction(fn: unknown, args: any[]): Promise<any> {
    return this.callFunctionAsync(fn, args);
  }

  /**
   * Despacho de chamada com a bifurcação da RFC-051 §3.3: uma função marcada
   * `maySuspend === false` roda por `callFunctionSync`, sem Promise; qualquer
   * outra (ou no modo `FLEX_FORCE_ASYNC=1`) segue pelo caminho assíncrono.
   */
  private async callFunctionAsync(fn: unknown, args: any[]): Promise<any> {
    if (!(fn instanceof FlexFunction)) {
      throw new Error("TypeError: Not a function");
    }

    if (!this.forceAsync && fn.declaration.maySuspend === false) {
      return this.callFunctionSync(fn, args);
    }

    // Escopo novo a partir de onde a função foi DEFINIDA (closure real)
    const functionEnv = new Environment(fn.closure, fn.declaration.slotCount);
    const params = fn.declaration.parameters;
    for (let index = 0; index < params.length; index++) {
      const param = params[index]!;
      if (param.resolvedSlot) {
        functionEnv.setAt(param.resolvedSlot.depth, param.resolvedSlot.slot, args[index]);
      } else {
        functionEnv.define(param.name, args[index]);
      }
    }

    try {
      for (const stmt of fn.declaration.body.body) {
        await this.evalAsyncStmt(stmt, functionEnv);
      }
    } catch (e) {
      if (e instanceof ReturnException) {
        return e.value; // Pega o valor e devolve para quem chamou!
      }
      throw e; // Se for um erro real, lança adiante!
    }
    return null; // Caso a função não tenha return
  }

  /** Igual a `callFunctionAsync`, mas síncrono: sem Promise e sem `await`. */
  private callFunctionSync(fn: FlexFunction, args: any[]): any {
    if (!(fn instanceof FlexFunction)) {
      throw new Error("TypeError: Not a function");
    }

    const functionEnv = new Environment(fn.closure, fn.declaration.slotCount);
    const params = fn.declaration.parameters;
    for (let index = 0; index < params.length; index++) {
      const param = params[index]!;
      if (param.resolvedSlot) {
        functionEnv.setAt(param.resolvedSlot.depth, param.resolvedSlot.slot, args[index]);
      } else {
        functionEnv.define(param.name, args[index]);
      }
    }

    try {
      for (const stmt of fn.declaration.body.body) {
        this.evalSyncStmt(stmt, functionEnv);
      }
    } catch (e) {
      if (e instanceof ReturnException) {
        return e.value;
      }
      throw e;
    }
    return null;
  }

  /**
   * Porta de entrada do avaliador assíncrono. Nós que não podem suspender são
   * entregues ao avaliador síncrono (RFC-051 §3.3): o `await` some, mas blocos
   * puros inteiros — inclusive dentro de funções suspensivas — ficam rápidos.
   */
  private async evalAsyncStmt(stmt: Stmt, env: Environment): Promise<void> {
    if (!this.forceAsync && !this.suspendingNodes.has(stmt)) {
      this.evalSyncStmt(stmt, env);
      return;
    }
    return this.evalAsyncStmtCore(stmt, env);
  }

  private async evalAsyncExpr(expr: Expr, env: Environment): Promise<any> {
    if (!this.forceAsync && !this.suspendingNodes.has(expr)) {
      return this.evalSyncExpr(expr, env);
    }
    return this.evalAsyncExprCore(expr, env);
  }

  private isEnumVariant(value: unknown): value is EnumVariantValue {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as any).kind === "EnumVariant"
    );
  }

  /**
   * Executa um combinador de `Result`/`Option` (RFC-049). Devolve o valor já
   * pronto, para o `CallExpr` não cair nos ramos genéricos de método.
   *
   * Avaliação: os combinadores comuns são estritos quanto ao argumento (a
   * expressão do fallback é avaliada mesmo quando há valor), mas `map`,
   * `map_err`, `and_then`, `filter` e `unwrap_or_else` só **chamam** a closure
   * quando o caminho correspondente existe — a diferença observável da §4.
   */
  private async evalAsyncCallEnumMethod(
    value: EnumVariantValue,
    expr: Extract<Expr, { kind: "CallExpr" }>,
    env: Environment,
  ): Promise<any> {
    const property = expr.caller.kind === "MemberExpr" ? expr.caller.property : "";
    const span = expr.caller.span ?? expr.span;
    const evaluateArgs = async (): Promise<any[]> => {
      const evaluated: any[] = [];
      for (const arg of expr.args) {
        evaluated.push(await this.evalAsyncExpr(arg, env));
      }
      return evaluated;
    };
    const isResult = value.enumName === "Result";
    const isOption = value.enumName === "Option";
    const success = isResult
      ? value.variantName === "Ok"
      : isOption
        ? value.variantName === "Some"
        : false;
    const payload = value.payload[0];

    if (property === "unwrap") {
      throw new FlexError(
        "E2048",
        `Method 'unwrap' does not exist on ${value.enumName}`,
        span,
        "use `expect(msg)` to abort with a message, or `unwrap_or(v)` / `unwrap_or_else(f)` for a default value",
      );
    }

    if (isResult) {
      switch (property) {
        case "is_ok":
          return success;
        case "is_err":
          return !success;
        case "map": {
          const [fn] = await evaluateArgs();
          if (!success) return value;
          return resultOk(await this.callFunctionAsync(fn, [payload]));
        }
        case "map_err": {
          const [fn] = await evaluateArgs();
          if (success) return value;
          return resultErr(await this.callFunctionAsync(fn, [payload]));
        }
        case "and_then": {
          const [fn] = await evaluateArgs();
          if (!success) return value;
          return await this.callFunctionAsync(fn, [payload]);
        }
        case "unwrap_or": {
          const [fallback] = await evaluateArgs();
          return success ? payload : fallback;
        }
        case "unwrap_or_else": {
          const [fn] = await evaluateArgs();
          return success ? payload : await this.callFunctionAsync(fn, [payload]);
        }
        case "ok":
          return success ? optionSome(payload) : optionNone();
        case "expect": {
          const [message] = await evaluateArgs();
          if (success) return payload;
          throw new FlexError(
            "E2050",
            `${message}: ${String(payload)}`,
            span,
          );
        }
      }
    }

    if (isOption) {
      switch (property) {
        case "is_some":
          return success;
        case "is_none":
          return !success;
        case "map": {
          const [fn] = await evaluateArgs();
          if (!success) return value;
          return optionSome(await this.callFunctionAsync(fn, [payload]));
        }
        case "and_then": {
          const [fn] = await evaluateArgs();
          if (!success) return value;
          return await this.callFunctionAsync(fn, [payload]);
        }
        case "filter": {
          const [fn] = await evaluateArgs();
          if (!success) return value;
          return (await this.callFunctionAsync(fn, [payload])) ? value : optionNone();
        }
        case "unwrap_or": {
          const [fallback] = await evaluateArgs();
          return success ? payload : fallback;
        }
        case "unwrap_or_else": {
          const [fn] = await evaluateArgs();
          return success ? payload : await this.callFunctionAsync(fn, []);
        }
        case "ok_or": {
          const [error] = await evaluateArgs();
          return success ? resultOk(payload) : resultErr(error);
        }
        case "expect": {
          const [message] = await evaluateArgs();
          if (success) return payload;
          throw new FlexError("E2050", String(message), span);
        }
      }
    }

    throw new FlexError(
      "E2048",
      `Method '${property}' not found on ${value.enumName}`,
      span,
    );
  }

  private async evalAsyncStmtCore(stmt: Stmt, env: Environment): Promise<void> {
    switch (stmt.kind) {
      case "ScopeStmt":
        const scopeEnv = new Environment(env);
        // Lista de promessas onde as "green threads" (spawns) vão se registrar
        const spawnPromises: Promise<void>[] = [];
        scopeEnv.define("__scope_promises__", spawnPromises);

        // Executa o corpo síncrono/assíncrono do escopo (que pode disparar os spawns)
        await this.evalAsyncStmt(stmt.body, scopeEnv);

        // Aguarda todos os filhos terminarem. Se houver deadline, cria uma corrida (race)
        if (stmt.deadline) {
          const deadlineValue = await this.evalAsyncExpr(stmt.deadline, env);
          const timeoutPromise = new Promise<void>((_, reject) => 
              setTimeout(() => reject(new Error("TimeoutError: Scope deadline exceeded")), deadlineValue)
          );
          await Promise.race([Promise.all(spawnPromises), timeoutPromise]);
        } else {
          await Promise.all(spawnPromises);
        }
        break;

      case "SpawnStmt":
        // Busca a lista de promessas do escopo mais próximo
        let currentEnv: Environment | undefined = env;
        let promisesList: Promise<void>[] | null = null;
        while (currentEnv) {
          if (currentEnv.has("__scope_promises__")) {
             promisesList = currentEnv.get("__scope_promises__");
             break;
          }
          currentEnv = currentEnv.parent;
        }

        if (!promisesList) {
          throw new Error("RuntimeError: spawn called outside of a scope block");
        }

        const spawnEnv = new Environment(env);
        // Dispara a rotina assincronamente e não aguarda aqui! (Goroutine style)
        const task = (async () => {
             try {
                 await this.evalAsyncStmt(stmt.body, spawnEnv);
             } catch (e: any) {
                 const entry = {
                     level: "error",
                     msg: "panic in spawned task",
                     panic: e.message || String(e),
                     ts: new Date().toISOString(),
                 };
                 console.log(JSON.stringify(entry));
             }
        })();
        promisesList.push(task);
        break;

      case "MatchStmt":
        const matchValue = await this.evalAsyncExpr(stmt.value, env);
        if (typeof matchValue === "object" && matchValue !== null && matchValue.kind === "EnumVariant") {
            // Os braços são testados na ordem de escrita; um guard (RFC-050
            // §3.2) é avaliado depois do binding e, se falhar, o próximo
            // braço é testado. O wildcard `_` (RFC-050 §3.1) chega aqui
            // quando nenhum braço anterior casou.
            let matched = false;
            for (const arm of stmt.arms) {
                if (arm.pattern === "variant" &&
                    (arm.enumName !== matchValue.enumName || arm.variantName !== matchValue.variantName)) {
                    continue;
                }
                const armEnv = new Environment(env);
                if (arm.pattern === "variant") {
                    for (let i = 0; i < arm.binders.length; i++) {
                        armEnv.define(arm.binders[i], matchValue.payload[i]);
                    }
                }
                // Sincroniza os slots dos binders (endereços do Resolver).
                if (arm.resolvedSlots) {
                    for (let i = 0; i < arm.resolvedSlots.length; i++) {
                        const ref = arm.resolvedSlots[i]!;
                        armEnv.setAt(ref.depth, ref.slot, matchValue.payload[i]);
                    }
                }
                // Guard: avaliado depois do binding (os binders já estão
                // disponíveis na condição).
                if (arm.guard) {
                    const guardValue = await this.evalAsyncExpr(arm.guard, armEnv);
                    if (!guardValue) {
                        continue;
                    }
                }
                await this.evalAsyncStmt(arm.body, armEnv);
                matched = true;
                break;
            }
            if (!matched) {
                throw new Error(`RuntimeError: No match arm found for ${matchValue.enumName}.${matchValue.variantName}`);
            }
            return;
        }
        throw new Error("RuntimeError: Cannot match on non-enum value");
        
      case "EnumDeclaration":
        // Guardamos a declaracao para acesso em MemberExpr
        env.define(stmt.name, stmt);
        break;
        
      case "ExpressionStatement":
        await this.evalAsyncExpr(stmt.expression, env);
        break;

      case "ImplDeclaration":
        // Guardamos a lista de métodos como FlexFunctions atrelada ao nome da Struct na memória global
        const flexMethods = stmt.methods.map(m => new FlexFunction(m, env));
        env.define(`impl_${stmt.structName}`, flexMethods);
        break;

      case "StructDeclaration":
        env.define(stmt.name, stmt);
        break;
      case "TraitDeclaration":
        // Apenas definição
        break;

      case "ImportDeclaration": {
        if (isLocalModule(stmt.moduleName)) {
          // Módulos locais têm suas declarações avaliadas na ordem topológica
          break;
        }
        // O módulo nativo injeta seus valores no ambiente (RFC-003)
        const path = modulePath(stmt.moduleName);
        const mod = registry.get(path);
        if (!mod) {
          throw new Error(`ImportError: Module '${path}' not found`);
        }
        for (const [name, binding] of Object.entries(mod.runtimeBinding(this))) {
          env.define(name, binding);
        }
        break;
      }
      case "FunctionDeclaration":
        // Guardamos a declaração envolta em uma closure (FlexFunction)
        const flexFunc = new FlexFunction(stmt, env);
        env.define(stmt.name, flexFunc);
        break;
      case "ReturnStmt":
        // Avalia o valor e lança a exceção controlada para interromper o fluxo
        const returnValue = stmt.value
          ? await this.evalAsyncExpr(stmt.value, env)
          : null;
        throw new ReturnException(returnValue);
      case "ConstDeclaration":
      case "VarDeclaration":
        const value = await this.evalAsyncExpr(stmt.value, env);
        if (stmt.resolvedSlot) {
          env.setAt(stmt.resolvedSlot.depth, stmt.resolvedSlot.slot, value);
        } else {
          env.define(stmt.name, value);
        }
        break;
      case "PrintStmt":
        const output = await this.evalAsyncExpr(stmt.value, env);
        this.stdout(this.formatOutput(output));
        break;
      case "BlockStmt":
        // Cria um NOVO escopo isolado que herda do ambiente pai
        const blockEnv = new Environment(env, stmt.slotCount);
        for (const blockStmt of stmt.body) {
          await this.evalAsyncStmt(blockStmt, blockEnv);
        }
        break;
      case "BreakStmt":
        throw new BreakException();
      case "ContinueStmt":
        throw new ContinueException();
      case "IfStmt":
        const conditionValue = await this.evalAsyncExpr(stmt.condition, env);
        if (conditionValue) {
          await this.evalAsyncStmt(stmt.consequent, env);
        } else if (stmt.alternate) {
          await this.evalAsyncStmt(stmt.alternate, env);
        }
        break;
      case "ForStmt":
        if (stmt.iterable.kind === "RangeExpr") {
          const startValue = await this.evalAsyncExpr(stmt.iterable.start, env);
          const endValue = await this.evalAsyncExpr(stmt.iterable.end, env);
          let idx = 0;
          for (let i = startValue; i < endValue; i++, idx++) {
            // A cada iteração do loop, criamos um escopo limpo para não misturar os dados
            const loopEnv = new Environment(env);
            loopEnv.define(stmt.iteratorName, i);
            if (stmt.indexName) {
              loopEnv.define(stmt.indexName, idx);
            }
            // Sincroniza os slots dos nomes de laço (endereços do Resolver).
            if (stmt.resolvedSlots) {
              for (let s = 0; s < stmt.resolvedSlots.length; s++) {
                const ref = stmt.resolvedSlots[s]!;
                const val = s === 0 ? i : idx;
                loopEnv.setAt(ref.depth, ref.slot, val);
              }
            }
            try {
              await this.evalAsyncStmt(stmt.body, loopEnv);
            } catch (e) {
              if (e instanceof BreakException) break;
              if (e instanceof ContinueException) continue;
              throw e;
            }
          }
        } else {
          const collection = await this.evalAsyncExpr(stmt.iterable, env);
          if (Array.isArray(collection) || typeof collection === "string") {
            for (let i = 0; i < collection.length; i++) {
              const loopEnv = new Environment(env);
              loopEnv.define(stmt.iteratorName, collection[i]);
              if (stmt.indexName) {
                loopEnv.define(stmt.indexName, i);
              }
              // Sincroniza os slots dos nomes de laço (endereços do Resolver).
              if (stmt.resolvedSlots) {
                for (let s = 0; s < stmt.resolvedSlots.length; s++) {
                  const ref = stmt.resolvedSlots[s]!;
                  const val = s === 0 ? collection[i] : i;
                  loopEnv.setAt(ref.depth, ref.slot, val);
                }
              }
              try {
                await this.evalAsyncStmt(stmt.body, loopEnv);
              } catch (e) {
                if (e instanceof BreakException) break;
                if (e instanceof ContinueException) continue;
                throw e;
              }
            }
          } else if (collection instanceof Map) {
            for (const [key, value] of collection.entries()) {
              const loopEnv = new Environment(env);
              loopEnv.define(stmt.iteratorName, key);
              if (stmt.indexName) {
                loopEnv.define(stmt.indexName, value);
              }
              // Sincroniza os slots dos nomes de laço (endereços do Resolver).
              if (stmt.resolvedSlots) {
                for (let s = 0; s < stmt.resolvedSlots.length; s++) {
                  const ref = stmt.resolvedSlots[s]!;
                  const val = s === 0 ? key : value;
                  loopEnv.setAt(ref.depth, ref.slot, val);
                }
              }
              try {
                await this.evalAsyncStmt(stmt.body, loopEnv);
              } catch (e) {
                if (e instanceof BreakException) break;
                if (e instanceof ContinueException) continue;
                throw e;
              }
            }
          } else {
            throw new Error(`TypeError: Value of type '${typeof collection}' is not iterable`);
          }
        }
        break;
      case "WhileStmt":
        while (await this.evalAsyncExpr(stmt.condition, env)) {
          const loopEnv = new Environment(env);
          try {
            await this.evalAsyncStmt(stmt.body, loopEnv);
          } catch (e) {
            if (e instanceof BreakException) break;
            if (e instanceof ContinueException) continue;
            throw e;
          }
        }
        break;
      default:
        // O TS garante que tratamos todos os "kinds" de Stmt aqui
        throw new Error(`Statement not implemented in the interpreter`);
    }
  }

  private async evalAsyncExprCore(expr: Expr, env: Environment): Promise<any> {
    switch (expr.kind) {
      case "AssignmentExpr":
        const assignValue = await this.evalAsyncExpr(expr.value, env);
        if (expr.assignee.kind === "Identifier") {
          // Se o alvo foi anotado com (depth, slot), escreve diretamente pelo
          // endereço de slot, evitando acesso por nome/Map no caminho quente.
          if (expr.assignee.resolvedSlot) {
            env.setAt(expr.assignee.resolvedSlot.depth, expr.assignee.resolvedSlot.slot, assignValue);
          } else {
            env.assign(expr.assignee.symbol, assignValue);
          }
          return assignValue;
        } else if (expr.assignee.kind === "MemberExpr") {
          const objectInstance = await this.evalAsyncExpr(expr.assignee.object, env);
          if (!(objectInstance instanceof Map)) {
            throw new Error("TypeError: Cannot assign to property on non-object.");
          }
          objectInstance.set(expr.assignee.property, assignValue);
          return assignValue;
        } else if (expr.assignee.kind === "IndexExpr") {
          const arrayInstance = await this.evalAsyncExpr(expr.assignee.object, env);
          if (!Array.isArray(arrayInstance)) {
            throw new Error("TypeError: Cannot index into a non-array.");
          }
          const indexValue = await this.evalAsyncExpr(expr.assignee.index, env);
          if (indexValue < 0 || indexValue >= arrayInstance.length) {
            throw new Error(`RuntimeError: index out of range [${indexValue}] with length ${arrayInstance.length}`);
          }
          arrayInstance[indexValue] = assignValue;
          return assignValue;
        } else {
          throw new Error(`SyntaxError: Invalid assignment target`);
        }

      case "MapLiteral":
        const mapObj = new Map<string, any>();
        for (const prop of expr.properties) {
          mapObj.set(prop.key, await this.evalAsyncExpr(prop.value, env));
        }
        return mapObj;

      case "StructExpr":
        // 1. Validar se o molde da Struct existe na memória (Type Checking em tempo de execução)
        const structBlueprint = env.get(expr.structName);
        if (!structBlueprint || structBlueprint.kind !== "StructDeclaration") {
          throw new Error(
            `TypeError: Struct '${expr.structName}' not declared`,
          );
        }

        // 2. Criar a instância como um Mapa em memória
        const instance = new Map<string, any>();
        // TRUQUE: Guardamos uma propriedade invisível com o nome da Struct
        // para sabermos onde buscar os métodos dela depois
        instance.set("__structName", expr.structName);

        for (const prop of expr.properties) {
          const evalValue = await this.evalAsyncExpr(prop.value, env);
          instance.set(prop.name, evalValue);
        }
        return instance;

      case "MemberExpr":
        const objectInstance = await this.evalAsyncExpr(expr.object, env);
        if (typeof objectInstance === "object" && objectInstance !== null && objectInstance.kind === "EnumDeclaration") {
             // Retorna um construtor parcial de variante ou a própria variante vazia
             const variantName = expr.property;
             const variant = objectInstance.variants.find((v: any) => v.name === variantName);
             if (variant && (!variant.payload || variant.payload.length === 0)) {
                 return { kind: "EnumVariant", enumName: objectInstance.name, variantName, payload: [] };
             }
             return { __isEnumConstructor: true, enumName: objectInstance.name, variantName };
        }
        if (isNativeObject(objectInstance)) {
          return objectInstance[expr.property];
        }
        if (!(objectInstance instanceof Map)) {
          throw new Error("TypeError: Cannot access property on non-object.");
        }
        return objectInstance.get(expr.property);

      case "CallExpr":
        // 1. Verificamos se é a chamada de um MÉTODO (ex: p.sum())
        if (expr.caller.kind === "MemberExpr") {
          
          // Channel é primitivo da linguagem: existe sem import
          if (expr.caller.object.kind === "Identifier" && expr.caller.object.symbol === "Channel" && expr.caller.property === "new") {
              return new FlexChannel();
          }

          // Construtores estáticos de HashMap (RFC-023)
          if (expr.caller.object.kind === "Identifier" && expr.caller.object.symbol === "HashMap") {
            if (expr.caller.property === "new") {
              return new Map();
            }
            if (expr.caller.property === "from") {
              const arg = await this.evalAsyncExpr(expr.args[0], env);
              if (arg instanceof Map) {
                return new Map(arg);
              }
              if (arg && typeof arg === "object") {
                return new Map(Object.entries(arg));
              }
              return new Map();
            }
          }

          const objectInstanceCall = await this.evalAsyncExpr(expr.caller.object, env);

          // Combinadores de Result/Option (RFC-049): o valor de enum é o mesmo
          // shape `{ kind: "EnumVariant", ... }` que `?` e `match` já consomem.
          if (this.isEnumVariant(objectInstanceCall)) {
            return await this.evalAsyncCallEnumMethod(objectInstanceCall, expr, env);
          }

          if (isNativeObject(objectInstanceCall)) {
            const nativeFn = objectInstanceCall[expr.caller.property];
            if (typeof nativeFn !== "function") {
              throw new Error(`RuntimeError: Native function '${expr.caller.property}' not found`);
            }
            const args = [];
            for (const arg of expr.args) {
                 args.push(await this.evalAsyncExpr(arg, env));
            }
            return await nativeFn.apply(objectInstanceCall, args);
          }

          // Suporte a métodos de HashMap (RFC-023).
          // Instâncias de struct também são `Map` (ver StructExpr), então sem a
          // exclusão abaixo um método de usuário chamado `get`/`set`/`len`/...
          // seria silenciosamente sequestrado por este bloco — `box.get()` virava
          // `HashMap.get(undefined)` e devolvia `Option.None`.
          if (objectInstanceCall instanceof Map && !objectInstanceCall.has("__structName")) {
            const evaluatedArgs = [];
            for (const arg of expr.args) {
              evaluatedArgs.push(await this.evalAsyncExpr(arg, env));
            }
            switch (expr.caller.property) {
              case "len":
                return objectInstanceCall.size;
              case "is_empty":
                return objectInstanceCall.size === 0;
              case "get": {
                const key = evaluatedArgs[0];
                if (objectInstanceCall.has(key)) {
                  return optionSome(objectInstanceCall.get(key));
                }
                return optionNone();
              }
              case "set": {
                objectInstanceCall.set(evaluatedArgs[0], evaluatedArgs[1]);
                return undefined;
              }
              case "remove": {
                const key = evaluatedArgs[0];
                if (objectInstanceCall.has(key)) {
                  const val = objectInstanceCall.get(key);
                  objectInstanceCall.delete(key);
                  return optionSome(val);
                }
                return optionNone();
              }
              case "contains_key":
                return objectInstanceCall.has(evaluatedArgs[0]);
              case "keys":
                return Array.from(objectInstanceCall.keys());
              case "values":
                return Array.from(objectInstanceCall.values());
            }
          }

          // Chamada nativa (construtor estático de módulo, método de canal, de
          // servidor...): todo objeto nativo expõe seus métodos como funções,
          // então um caminho só atende a todos os módulos.
          const native = nativeMethod(objectInstanceCall, expr.caller.property);
          if (native) {
              const args = [];
              for (const arg of expr.args) {
                  args.push(await this.evalAsyncExpr(arg, env));
              }
              return await native(...args);
          }

          // Tratamento de metodos dinâmicos (como res.json)
          if (objectInstanceCall instanceof Map && objectInstanceCall.has(expr.caller.property)) {
              const dynMethod = objectInstanceCall.get(expr.caller.property);
              if (typeof dynMethod === "function") {
                  const args = [];
                  for (const arg of expr.args) {
                      args.push(await this.evalAsyncExpr(arg, env));
                  }
                  return dynMethod(...args);
              }
          }
          
          // Suporte a métodos de conversão em números primitivos (Float/Int)
          if (typeof objectInstanceCall === "number") {
              if (expr.caller.property === "to_string") {
                  return String(objectInstanceCall);
              }
              if (expr.caller.property === "to_float") {
                  return objectInstanceCall;
              }
              if (expr.caller.property === "to_int") {
                  return Math.trunc(objectInstanceCall);
              }
              throw new Error(`TypeError: Method '${expr.caller.property}' not found on number`);
          }

          // Suporte a métodos em boolean primitivo (Bool)
          if (typeof objectInstanceCall === "boolean") {
              if (expr.caller.property === "to_string") {
                  return String(objectInstanceCall);
              }
              throw new Error(`TypeError: Method '${expr.caller.property}' not found on boolean`);
          }

          // Suporte a métodos de String (RFC-019)
          if (typeof objectInstanceCall === "string") {
            const evaluatedArgs = [];
            for (const arg of expr.args) {
              evaluatedArgs.push(await this.evalAsyncExpr(arg, env));
            }
            switch (expr.caller.property) {
              case "len":
                return Array.from(objectInstanceCall).length;
              case "contains":
                return objectInstanceCall.includes(evaluatedArgs[0]);
              case "starts_with":
                return objectInstanceCall.startsWith(evaluatedArgs[0]);
              case "ends_with":
                return objectInstanceCall.endsWith(evaluatedArgs[0]);
              case "to_upper":
                return objectInstanceCall.toUpperCase();
              case "to_lower":
                return objectInstanceCall.toLowerCase();
              case "trim":
                return objectInstanceCall.trim();
              case "split":
                return objectInstanceCall.split(evaluatedArgs[0]);
              case "replace":
                return objectInstanceCall.replaceAll(evaluatedArgs[0], evaluatedArgs[1]);
              case "substring": {
                const chars = Array.from(objectInstanceCall);
                const start = Math.max(0, Math.min(chars.length, evaluatedArgs[0]));
                const end = Math.max(start, Math.min(chars.length, evaluatedArgs[1]));
                return chars.slice(start, end).join("");
              }
              case "index_of": {
                const sub = evaluatedArgs[0];
                const rawIdx = objectInstanceCall.indexOf(sub);
                if (rawIdx === -1) {
                  return optionNone();
                }
                const charIdx = Array.from(objectInstanceCall.slice(0, rawIdx)).length;
                return optionSome(charIdx);
              }
              default:
                throw new Error(`TypeError: Method '${expr.caller.property}' not found on string`);
            }
          }

          // Suporte a métodos de Array (RFC-020)
          if (Array.isArray(objectInstanceCall)) {
            const prop = expr.caller.property;
            switch (prop) {
              case "len":
                return objectInstanceCall.length;
              case "is_empty":
                return objectInstanceCall.length === 0;
              case "contains": {
                const item = await this.evalAsyncExpr(expr.args[0], env);
                return objectInstanceCall.includes(item);
              }
              case "slice": {
                const start = await this.evalAsyncExpr(expr.args[0], env);
                const end = await this.evalAsyncExpr(expr.args[1], env);
                return objectInstanceCall.slice(start, end);
              }
              case "concat": {
                const other = await this.evalAsyncExpr(expr.args[0], env);
                return objectInstanceCall.concat(other);
              }
              case "push": {
                const item = await this.evalAsyncExpr(expr.args[0], env);
                objectInstanceCall.push(item);
                return undefined;
              }
              case "pop": {
                if (objectInstanceCall.length === 0) {
                  return optionNone();
                }
                const popped = objectInstanceCall.pop();
                return optionSome(popped);
              }
              case "sort": {
                objectInstanceCall.sort((a, b) => {
                  if (typeof a === "number" && typeof b === "number") return a - b;
                  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
                  return 0;
                });
                return undefined;
              }
              case "map": {
                const fn = await this.evalAsyncExpr(expr.args[0], env);
                const result = [];
                for (const item of objectInstanceCall) {
                  result.push(await this.callFunctionAsync(fn, [item]));
                }
                return result;
              }
              case "filter": {
                const fn = await this.evalAsyncExpr(expr.args[0], env);
                const result = [];
                for (const item of objectInstanceCall) {
                  const keep = await this.callFunctionAsync(fn, [item]);
                  if (keep) result.push(item);
                }
                return result;
              }
              case "find": {
                const fn = await this.evalAsyncExpr(expr.args[0], env);
                for (const item of objectInstanceCall) {
                  const match = await this.callFunctionAsync(fn, [item]);
                  if (match) return optionSome(item);
                }
                return optionNone();
              }
              case "for_each": {
                const fn = await this.evalAsyncExpr(expr.args[0], env);
                for (const item of objectInstanceCall) {
                  await this.callFunctionAsync(fn, [item]);
                }
                return undefined;
              }
              default:
                throw new Error(`TypeError: Method '${prop}' not found on Array`);
            }
          }

          // Se for Enum, repassa para a lógica geral de Call abaixo que captura __isEnumConstructor
          if (typeof objectInstanceCall === "object" && objectInstanceCall !== null && objectInstanceCall.kind === "EnumDeclaration") {
              // Pula o bloco if de método.
          } else {
              if (!(objectInstanceCall instanceof Map)) {
                // Defesa em profundidade: um caminho que escape do checker ainda
                // precisa virar diagnóstico, nunca "erro interno do compilador".
                throw new FlexError(
                  "E2048",
                  `Method '${(expr.caller as any).property}' not found on value`,
                  expr.caller.span ?? expr.span,
                );
              }

              // Lógica original de chamada de método...
              const structName = objectInstanceCall.get("__structName");
              const methodMap = this.globalEnv.get(`impl_${structName}`);
              if (!methodMap) {
                throw new FlexError(
                  "E2048",
                  `No impl block found for '${structName}'`,
                  expr.caller.span ?? expr.span,
                );
              }
              const methodFunc = methodMap.find((m: any) => m.declaration.name === (expr.caller as any).property);
              if (!methodFunc) {
                throw new FlexError(
                  "E2048",
                  `Method '${(expr.caller as any).property}' not found on '${structName}'`,
                  expr.caller.span ?? expr.span,
                );
              }

              const args: any[] = [];
              for (const arg of expr.args) {
                  args.push(await this.evalAsyncExpr(arg, env));
              }
              
              const methodEnv = new Environment(methodFunc.closure);
              methodEnv.define("self", objectInstanceCall);

              let argOffset = 0;
              if (methodFunc.declaration.parameters.length > 0 && methodFunc.declaration.parameters[0].name === "self") {
                  argOffset = 1;
              }

              // Bindings do frame do método, na ordem dos slots: "self"
              // (slot 0) e os demais parâmetros.
              const frameSlotValues: any[] = [objectInstanceCall];
              methodFunc.declaration.parameters.forEach((param: any, index: number) => {
                if (param.name !== "self") {
                    const val = args[index - argOffset];
                    methodEnv.define(param.name, val);
                    frameSlotValues.push(val);
                }
              });
              // Sincroniza os slots do frame do método (endereços do Resolver).
              for (let i = 0; i < frameSlotValues.length; i++) {
                methodEnv.setAt(0, i, frameSlotValues[i]);
              }

              try {
                for (const blockStmt of methodFunc.declaration.body.body) {
                  await this.evalAsyncStmt(blockStmt, methodEnv);
                }
              } catch (e) {
                if (e instanceof ReturnException) {
                  return e.value;
                }
                throw e;
              }
              return null;
          }
        }

        if (expr.caller.kind === "Identifier") {
          if (expr.caller.symbol === "parse_int") {
            const raw = await this.evalAsyncExpr(expr.args[0], env);
            const str = String(raw).trim();
            if (!/^-?\d+$/.test(str)) {
              return resultErr(`invalid integer: ${str}`);
            }
            const num = parseInt(str, 10);
            if (isNaN(num)) {
              return resultErr(`invalid integer: ${str}`);
            }
            return resultOk(num);
          }
          if (expr.caller.symbol === "parse_float") {
            const raw = await this.evalAsyncExpr(expr.args[0], env);
            const str = String(raw).trim();
            if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(str)) {
              return resultErr(`invalid float: ${str}`);
            }
            const num = parseFloat(str);
            if (isNaN(num)) {
              return resultErr(`invalid float: ${str}`);
            }
            return resultOk(num);
          }
        }

        const func = await this.evalAsyncExpr(expr.caller, env);

        if (func && func.__isEnumConstructor) {
             const args = [];
             for (const arg of expr.args) {
                  args.push(await this.evalAsyncExpr(arg, env));
             }
             return { kind: "EnumVariant", enumName: func.enumName, variantName: func.variantName, payload: args };
        }

        if (func instanceof FlexFunction) {
            // 2. avaliamos os argumentos passados
            const args = [];
            for (const arg of expr.args) {
                 args.push(await this.evalAsyncExpr(arg, env));
            }
            return await this.callFunctionAsync(func, args);
        }

        if (typeof func === "function") {
            const args = [];
            for (const arg of expr.args) {
                 args.push(await this.evalAsyncExpr(arg, env));
            }
            return await func(...args);
        }
        throw new Error(`TypeError: Not a function`);

      case "NumericLiteral":
        return expr.value;
      case "BooleanLiteral":
        return expr.value;
      case "StringLiteral":
        return expr.value;
      case "StringInterpolationExpr":
        const parts = [];
        for (const p of expr.parts) {
            if (typeof p === "string") {
                parts.push(p);
            } else {
                parts.push(this.formatOutput(await this.evalAsyncExpr(p, env)));
            }
        }
        return parts.join("");

      case "TryExpr":
        const tryValue = await this.evalAsyncExpr(expr.expression, env);
        if (
          typeof tryValue === "object" &&
          tryValue !== null &&
          tryValue.kind === "EnumVariant" &&
          isBuiltinType(tryValue.enumName)
        ) {
            if (isSuccessVariant(tryValue.enumName, tryValue.variantName)) {
                return tryValue.payload.length > 0 ? tryValue.payload[0] : null;
            }
            // Qualquer outra variante (Err/None) é propagada como está
            throw new ReturnException(tryValue);
        }
        throw new Error("RuntimeError: ? operator can only be applied to Result or Option");

      case "CatchExpr": {
        const tryValue = await this.evalAsyncExpr(expr.expression, env);
        if (
          typeof tryValue === "object" &&
          tryValue !== null &&
          tryValue.kind === "EnumVariant" &&
          tryValue.enumName === "Result"
        ) {
          if (tryValue.variantName === "Ok") {
            return tryValue.payload.length > 0 ? tryValue.payload[0] : null;
          }
          const catchEnv = new Environment(env);
          catchEnv.define(expr.errorBinder, tryValue.payload.length > 0 ? tryValue.payload[0] : null);
          // Sincroniza o slot do binder do catch (endereço do Resolver).
          if (expr.resolvedSlot) {
            catchEnv.setAt(expr.resolvedSlot.depth, expr.resolvedSlot.slot, tryValue.payload.length > 0 ? tryValue.payload[0] : null);
          }
          let lastResult: unknown = undefined;
          for (const s of expr.body.body) {
            if (s.kind === "ExpressionStatement") {
              lastResult = await this.evalAsyncExpr(s.expression, catchEnv);
            } else {
              await this.evalAsyncStmt(s, catchEnv);
            }
          }
          return lastResult;
        }
        throw new Error("RuntimeError: catch operator can only be applied to Result");
      }

      case "Identifier": {
        // Se o Resolver anotou (depth, slot), lê pelo endereço de slot;
        // caso contrário, cai no caminho por nome (fallback).
        if (expr.resolvedSlot) {
          const slotValue = env.getAt(expr.resolvedSlot.depth, expr.resolvedSlot.slot);
          if (slotValue !== undefined) {
            return slotValue;
          }
        }
        const value = env.get(expr.symbol);
        if (value === undefined) {
          throw new Error(
            `ReferenceError: Identifier '${expr.symbol}' is not defined`,
          );
        }
        return value;
      }
      case "LogicalExpr":
        const leftVal = await this.evalAsyncExpr(expr.left, env);
        if (expr.operator === "&&") {
          if (!leftVal) return leftVal;
          return await this.evalAsyncExpr(expr.right, env);
        } else if (expr.operator === "||") {
          if (leftVal) return leftVal;
          return await this.evalAsyncExpr(expr.right, env);
        }
        throw new Error(`Unknown logical operator: ${expr.operator}`);
      case "UnaryExpr":
        const arg = await this.evalAsyncExpr(expr.argument, env);
        if (expr.operator === "-") return -arg;
        if (expr.operator === "!") return !arg;
        throw new Error(`Unknown unary operator: ${expr.operator}`);
      case "ArrayLiteral":
        const elements = [];
        for (const e of expr.elements) {
             elements.push(await this.evalAsyncExpr(e, env));
        }
        return elements;
      case "IndexExpr":
        const obj = await this.evalAsyncExpr(expr.object, env);
        const idx = await this.evalAsyncExpr(expr.index, env);
        if (Array.isArray(obj)) {
          if (idx < 0 || idx >= obj.length) {
            throw new Error(`RuntimeError: index out of range [${idx}] with length ${obj.length}`);
          }
          return obj[idx];
        } else {
          throw new Error("TypeError: Indexing is only supported on arrays.");
        }
      case "BinaryExpr":
        const left = await this.evalAsyncExpr(expr.left, env);
        const right = await this.evalAsyncExpr(expr.right, env);
        switch (expr.operator) {
          case "+":
            return left + right;
          case "-":
            return left - right;
          case "*":
            return left * right;
          case "/": {
            const exprType = this.types.get(expr);
            const isIntDivision = exprType ? exprType.kind === "Int" : (Number.isInteger(left) && Number.isInteger(right));
            if (isIntDivision) {
              if (right === 0) {
                throw new Error("RuntimeError: division by zero");
              }
              return Math.trunc(left / right);
            }
            return left / right;
          }
          case "%":
            if (right === 0) {
              throw new Error("RuntimeError: division by zero");
            }
            return left % right;
          case "==":
            return left === right;
          case "!=":
            return left !== right;
          case ">":
            return left > right;
          case "<":
            return left < right;
          case ">=":
            return left >= right;
          case "<=":
            return left <= right;
          default:
            throw new Error(`Unknown operator ${expr.operator}`);
        }
      case "LambdaExpr": {
        // Lambda vira uma FlexFunction com uma FunctionDeclaration sintética.
        // O closure captura o ambiente atual, exatamente como funções nomeadas.
        const syntheticDecl: FunctionDeclaration = {
          kind: "FunctionDeclaration",
          name: "__lambda",
          parameters: expr.parameters,
          returnType: undefined,
          body: expr.body,
        };
        return new FlexFunction(syntheticDecl, env);
      }
      case "RangeExpr": {
        const rStart = await this.evalAsyncExpr(expr.start, env);
        const rEnd = await this.evalAsyncExpr(expr.end, env);
        const arr: number[] = [];
        for (let i = rStart; i < rEnd; i++) arr.push(i);
        return arr;
      }
      case "MatchExpr": {
        // RFC-050 §3.3: `match` como expressão. O valor do match é o valor
        // do braço vencedor (a última expressão do bloco do braço).
        return await this.evalAsyncMatchExpr(expr, env);
      }
      default:
        throw new Error(`Expression not implemented in the interpreter`);
    }
  }

  /**
   * Avalia um `MatchExpr`: os braços são testados na ordem de escrita e o
   * valor do match é o valor do braço vencedor (a última expressão do bloco).
   */
  private async evalAsyncMatchExpr(expr: MatchExpr, env: Environment): Promise<any> {
    const matchValue = await this.evalAsyncExpr(expr.value, env);
    if (typeof matchValue !== "object" || matchValue === null || matchValue.kind !== "EnumVariant") {
      throw new Error("RuntimeError: Cannot match on non-enum value");
    }
    for (const arm of expr.arms) {
      if (arm.pattern === "variant") {
        if (arm.enumName !== matchValue.enumName || arm.variantName !== matchValue.variantName) {
          continue;
        }
      }
      // O padrão casou (o wildcard `_` casa o que nenhum braço anterior pegou).
      const armEnv = new Environment(env);
      if (arm.pattern === "variant") {
        for (let i = 0; i < arm.binders.length; i++) {
          armEnv.define(arm.binders[i], matchValue.payload[i]);
        }
      }
      // Sincroniza os slots dos binders (endereços do Resolver).
      if (arm.resolvedSlots) {
        for (let i = 0; i < arm.resolvedSlots.length; i++) {
          const ref = arm.resolvedSlots[i]!;
          armEnv.setAt(ref.depth, ref.slot, matchValue.payload[i]);
        }
      }
      // Guard: avaliado depois do binding (os binders já estão disponíveis).
      if (arm.guard) {
        const guardValue = await this.evalAsyncExpr(arm.guard, armEnv);
        if (!guardValue) {
          continue;
        }
      }
      return await this.evalAsyncArmBodyValue(arm, armEnv);
    }
    throw new Error(`RuntimeError: No match arm found for ${matchValue.enumName}.${matchValue.variantName}`);
  }

  /**
   * Avalia o corpo de um braço de um `match` usado como expressão. O valor
   * do braço é a última expressão do bloco.
   */
  private async evalAsyncArmBodyValue(arm: MatchArm, env: Environment): Promise<any> {
    const stmts = arm.body.body;
    let value: any = undefined;
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]!;
      if (i === stmts.length - 1 && stmt.kind === "ExpressionStatement") {
        value = await this.evalAsyncExpr(stmt.expression, env);
      } else {
        await this.evalAsyncStmt(stmt, env);
      }
    }
    return value;
  }

  private formatOutput(val: any): string {
    if (val === Infinity) return "+Inf";
    if (val === -Infinity) return "-Inf";
    if (typeof val === "number" && isNaN(val)) return "NaN";
    if (Object.is(val, -0)) return "0";
    return String(val);
  }
}

interface SyncEvaluators {
  stmt: (stmt: Stmt, env: Environment) => void;
  expr: (expr: Expr, env: Environment) => any;
  matchExpr: (expr: MatchExpr, env: Environment) => any;
  armBodyValue: (arm: MatchArm, env: Environment) => any;
  callEnumMethod: (
    value: EnumVariantValue,
    expr: Extract<Expr, { kind: "CallExpr" }>,
    env: Environment,
  ) => any;
}

let cachedSyncEvaluators: SyncEvaluators | null = null;

/**
 * Converte um método `async` no gêmeo síncrono. Os corpos só chamam outros
 * métodos da própria classe (`this.evalAsyncX`/`this.callFunctionAsync`), que
 * a substituição de `Async` -> `Sync` reescreve para os pares certos; `await` é
 * removido e `async` some. O resultado é código-fonte JS real, avaliado uma
 * única vez com `new Function` — sem `eval` de escopo léxico.
 */
function toSyncSource(fn: Function): string {
  return Function.prototype.toString
    .call(fn)
    .replace(/Async/g, "Sync")
    .replace(/\basync\b\s*/g, "")
    .replace(/\bawait\b\s*/g, "");
}

/**
 * Gera os avaliadores síncronos a partir dos assíncronos, garantindo uma única
 * fonte de verdade (RFC-051 §3.3). Não há verificação de `maySuspend` aqui: o
 * chamador (`evalAsyncStmt`/`evalAsyncExpr`) só delega para cá quando o nó não
 * pode suspender, e as chamadas de função são decididas em `callFunctionAsync`.
 */
function getSyncEvaluators(): SyncEvaluators {
  if (cachedSyncEvaluators) return cachedSyncEvaluators;

  const proto = Interpreter.prototype as unknown as Record<string, Function>;
  const sources = [
    proto.evalAsyncStmtCore!,
    proto.evalAsyncExprCore!,
    proto.evalAsyncMatchExpr!,
    proto.evalAsyncArmBodyValue!,
    proto.evalAsyncCallEnumMethod!,
  ].map(toSyncSource);

  // Cada fonte é um método (`evalSyncX(...) { ... }`); montamos um objeto com
  // métodos abreviados e extraímos as funções. Chamadas como
  // `this.evalSyncStmt(...)` ligam o `this` à instância do interpretador.
  // As dependências vão como parâmetros do `new Function` para não depender de
  // escopo léxico (que uma minificação mudaria o nome das variáveis).
  const dependencies: Record<string, unknown> = {
    // Helper injetado pelo transpilador (tsx/esbuild) em nomes de função
    // internos; o código gerado roda fora do módulo e precisa dele no escopo.
    __name: <T>(fn: T): T => fn,
    Environment,
    FlexFunction,
    ReturnException,
    BreakException,
    ContinueException,
    FlexChannel,
    isNativeObject,
    nativeMethod,
    registry,
    modulePath,
    isLocalModule,
    FlexError,
    isBuiltinType,
    isSuccessVariant,
    optionSome,
    optionNone,
    resultOk,
    resultErr,
  };
  const factory = new Function(
    ...Object.keys(dependencies),
    "return ({" + sources.join(",\n") + "});",
  );
  const built = factory(...Object.values(dependencies)) as Record<string, Function>;

  cachedSyncEvaluators = {
    stmt: built.evalSyncStmtCore as SyncEvaluators["stmt"],
    expr: built.evalSyncExprCore as SyncEvaluators["expr"],
    matchExpr: built.evalSyncMatchExpr as SyncEvaluators["matchExpr"],
    armBodyValue: built.evalSyncArmBodyValue as SyncEvaluators["armBodyValue"],
    callEnumMethod: built.evalSyncCallEnumMethod as SyncEvaluators["callEnumMethod"],
  };
  return cachedSyncEvaluators;
}
