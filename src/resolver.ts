/**
 * Passe de Resolução Estática de Escopo (RFC-051 §4).
 *
 * Um passe entre a checagem e a execução que percorre a AST mantendo a
 * pilha de escopos léxicos e anota cada `Identifier` (e nós de binding:
 * `let`/`const`, parâmetros, variáveis de laço, binders de `match` e de
 * `catch`) com o par `(depth, slot)`.
 *
 * - `depth` — quantos ambientes subir a partir do ambiente corrente até
 *   o ambiente que guarda o slot (0 = escopo atual);
 * - `slot` — índice do valor dentro do array de slots daquele ambiente.
 *
 * Globais do módulo, símbolos importados e propriedades de struct continuam
 * resolvidos por nome — o interpretador usa o caminho por nome (Map) como
 * *fallback* quando o nó não carrega anotação de slot.
 *
 * O modelo de escopos aqui espelha a criação dos ambientes do interpretador
 * (`new Environment(env)` em blocos, laços, bras de `match`, escopos,
 * `spawn`, funções/lambdas e métodos), para que `getAt(depth, slot)` /
 * `setAt(depth, slot, val)` apontem para o ambiente correto.
 */
import type { Stmt, Expr, BlockStmt, MatchArm, SlotRef } from "./ast";
import type { ModuleGraph } from "./loader";

/** Um frame de escopo: o ambiente virtual correspondente a um `new Environment`. */
interface Frame {
  /** Nomes de binding declarados neste escopo, na ordem de declaração (índices de slot). */
  names: string[];
  /** Mapa nome → índice de slot neste escopo. */
  slots: Map<string, number>;
}

class Resolver {
  /** Pilha de escopos léxicos. O frame 0 é o escopo global do módulo. */
  private frames: Frame[] = [];

  constructor() {
    this.pushFrame();
  }

  // --- Gestão de frames ---

  private pushFrame(): Frame {
    const frame: Frame = { names: [], slots: new Map() };
    this.frames.push(frame);
    return frame;
  }

  private popFrame(): void {
    this.frames.pop();
  }

  private currentFrame(): Frame {
    return this.frames[this.frames.length - 1]!;
  }

  /**
   * Declara uma variável no escopo atual, atribuindo o próximo índice de slot.
   * O binding nasce com (depth, slot) = (0, slot): no momento da criação o
   * ambiente corrente é o do escopo onde a variável foi declarada.
   */
  private defineInCurrentFrame(name: string): SlotRef {
    const frame = this.currentFrame();
    const slot = frame.names.length;
    frame.names.push(name);
    frame.slots.set(name, slot);
    return { depth: 0, slot };
  }

  /**
   * Resolve um nome na pilha de escopos: devolve o endereço (depth, slot) do
   * binding mais interno (sombreamento) ou `undefined` quando o nome é
   * resolvido por nome (global, importado, função, struct, enum...).
   */
  private lookup(name: string): SlotRef | undefined {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const frame = this.frames[i]!;
      if (frame.slots.has(name)) {
        const slot = frame.slots.get(name)!;
        // depth = quantos ambientes subir a partir do escopo corrente
        // (frame do topo) até o frame que guarda o binding.
        const top = this.frames.length - 1;
        return { depth: top - i, slot };
      }
    }
    return undefined;
  }

  // --- Blocos ---

  /**
   * Resolve o corpo de um `BlockStmt`: cria um frame (o `blockEnv` do
   * interpretador) e percorre os statements com ele no escopo.
   */
  private resolveBlockIntoNewFrame(block: BlockStmt): void {
    const frame = this.pushFrame();
    block.slotCount = frame.names.length;
    for (const stmt of block.body) {
      this.resolveStmt(stmt);
    }
    this.popFrame();
  }

  // --- Expressões ---

  private resolveExpr(expr: Expr): void {
    if (!expr) return;
    switch (expr.kind) {
      case "Identifier": {
        const slot = this.lookup(expr.symbol);
        if (slot) {
          (expr as any).resolvedSlot = slot;
        }
        break;
      }
      case "NumericLiteral":
      case "BooleanLiteral":
      case "StringLiteral":
        break;
      case "StringInterpolationExpr": {
        for (const part of expr.parts) {
          if (typeof part === "string") continue;
          this.resolveExpr(part);
        }
        break;
      }
      case "BinaryExpr":
        this.resolveExpr(expr.left);
        this.resolveExpr(expr.right);
        break;
      case "LogicalExpr":
        this.resolveExpr(expr.left);
        this.resolveExpr(expr.right);
        break;
      case "UnaryExpr":
        this.resolveExpr(expr.argument);
        break;
      case "CallExpr": {
        this.resolveExpr(expr.caller);
        for (const arg of expr.args) {
          this.resolveExpr(arg);
        }
        break;
      }
      case "MemberExpr":
        this.resolveExpr(expr.object);
        break;
      case "ArrayLiteral":
        for (const el of expr.elements) {
          this.resolveExpr(el);
        }
        break;
      case "IndexExpr":
        this.resolveExpr(expr.object);
        this.resolveExpr(expr.index);
        break;
      case "TryExpr":
        this.resolveExpr(expr.expression);
        break;
      case "AssignmentExpr": {
        if (expr.assignee.kind === "Identifier") {
          // O alvo é um Identifier: anotá-lo para permitir setAt no runtime.
          this.resolveExpr(expr.assignee);
        } else {
          if (expr.assignee.kind === "MemberExpr") {
            this.resolveExpr(expr.assignee.object);
          } else if (expr.assignee.kind === "IndexExpr") {
            this.resolveExpr(expr.assignee.object);
            this.resolveExpr(expr.assignee.index);
          }
        }
        this.resolveExpr(expr.value);
        break;
      }
      case "StructExpr":
        for (const prop of expr.properties) {
          this.resolveExpr(prop.value);
        }
        break;
      case "LambdaExpr": {
        // Parâmetros em um novo frame (o closure da lambda) e o corpo
        // avaliado com esse frame no escopo, como no callFunction.
        const frame = this.pushFrame();
        for (const param of expr.parameters) {
          const slot = this.defineInCurrentFrame(param.name);
          (param as any).resolvedSlot = slot;
        }
        for (const stmt of expr.body.body) {
          this.resolveStmt(stmt);
        }
        this.popFrame();
        break;
      }
      case "MapLiteral":
        for (const prop of expr.properties) {
          this.resolveExpr(prop.value);
        }
        break;
      case "RangeExpr":
        this.resolveExpr(expr.start);
        this.resolveExpr(expr.end);
        break;
      case "CatchExpr": {
        this.resolveExpr(expr.expression);
        // O binder do catch nasce no frame do catch; o corpo do catch é
        // avaliado com esse frame no escopo (sem bloco extra).
        const frame = this.pushFrame();
        const slot = this.defineInCurrentFrame(expr.errorBinder);
        (expr as any).resolvedSlot = slot;
        for (const stmt of expr.body.body) {
          this.resolveStmt(stmt);
        }
        this.popFrame();
        break;
      }
      case "MatchExpr":
        this.resolveMatch(expr.value, expr.arms, true);
        break;
    }
  }

  // --- match (statement e expressão) ---

  /**
   * Resolve um `match` (statement ou expressão). No statement, o corpo de
   * cada braço é um bloco filho do armEnv (o interpretador cria um bloco
   * para ele); no match como expressão, o interpretador avalia os
   * statements diretos do corpo no escopo do armEnv, sem bloco extra.
   */
  private resolveMatch(value: Expr, arms: MatchArm[], isExpr: boolean): void {
    this.resolveExpr(value);
    for (const arm of arms) {
      // Cada braço tem o seu armEnv (novo frame); binders nascem nele.
      const frame = this.pushFrame();
      const slots: SlotRef[] = [];
      for (let i = 0; i < arm.binders.length; i++) {
        const slot = this.defineInCurrentFrame(arm.binders[i]);
        slots.push(slot);
      }
      (arm as any).resolvedSlots = slots;
      if (arm.guard) {
        this.resolveExpr(arm.guard);
      }
      if (isExpr) {
        for (const stmt of arm.body.body) {
          this.resolveStmt(stmt);
        }
      } else {
        this.resolveBlockIntoNewFrame(arm.body);
      }
      this.popFrame();
    }
  }

  // --- Statements ---

  resolveStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "VarDeclaration":
      case "ConstDeclaration": {
        this.resolveExpr(stmt.value);
        // O binding é declarado no escopo atual (depth 0, próximo slot).
        const slot = this.defineInCurrentFrame(stmt.name);
        (stmt as any).resolvedSlot = slot;
        break;
      }
      case "FunctionDeclaration": {
        // Parâmetros em um novo frame (filho do frame onde a função foi
        // declarada); o corpo é avaliado nesse frame no escopo.
        const frame = this.pushFrame();
        for (const param of stmt.parameters) {
          const slot = this.defineInCurrentFrame(param.name);
          (param as any).resolvedSlot = slot;
        }
        (stmt as any).slotCount = frame.names.length;
        for (const s of stmt.body.body) {
          this.resolveStmt(s);
        }
        this.popFrame();
        break;
      }
      case "BlockStmt": {
        this.resolveBlockIntoNewFrame(stmt);
        break;
      }
      case "IfStmt": {
        this.resolveExpr(stmt.condition);
        this.resolveBlockIntoNewFrame(stmt.consequent);
        if (stmt.alternate) {
          if (stmt.alternate.kind === "BlockStmt") {
            this.resolveBlockIntoNewFrame(stmt.alternate);
          } else {
            this.resolveStmt(stmt.alternate);
          }
        }
        break;
      }
      case "WhileStmt": {
        this.resolveExpr(stmt.condition);
        // frame do loopEnv (por iteração, sem bindings) + bloco do corpo
        this.pushFrame();
        this.resolveBlockIntoNewFrame(stmt.body);
        this.popFrame();
        break;
      }
      case "ForStmt": {
        if (stmt.iterable.kind === "RangeExpr") {
          this.resolveExpr(stmt.iterable.start);
          this.resolveExpr(stmt.iterable.end);
        } else {
          this.resolveExpr(stmt.iterable);
        }
        // Frame do loopEnv: os nomes de laço nascem nele (um slot por nome).
        this.pushFrame();
        const slots: SlotRef[] = [];
        const iterSlot = this.defineInCurrentFrame(stmt.iteratorName);
        slots.push(iterSlot);
        if (stmt.indexName) {
          slots.push(this.defineInCurrentFrame(stmt.indexName));
        }
        (stmt as any).resolvedSlots = slots;
        this.resolveBlockIntoNewFrame(stmt.body);
        this.popFrame();
        break;
      }
      case "MatchStmt":
        this.resolveMatch(stmt.value, stmt.arms, false);
        break;
      case "ScopeStmt": {
        // frame do scopeEnv (vazio; __scope_promises__ é resolvido por nome)
        this.pushFrame();
        this.resolveBlockIntoNewFrame(stmt.body);
        this.popFrame();
        break;
      }
      case "SpawnStmt": {
        this.pushFrame();
        this.resolveBlockIntoNewFrame(stmt.body);
        this.popFrame();
        break;
      }
      case "ReturnStmt":
        if (stmt.value) {
          this.resolveExpr(stmt.value);
        }
        break;
      case "PrintStmt":
        this.resolveExpr(stmt.value);
        break;
      case "ExpressionStatement":
        this.resolveExpr(stmt.expression);
        break;
      case "StructDeclaration":
      case "EnumDeclaration":
      case "TraitDeclaration":
      case "ImportDeclaration":
        // Nomeados por nome (globais/importados/structs/enums).
        break;
      case "ImplDeclaration": {
        // Métodos: frame com `self` (slot 0) + parâmetros (como no methodEnv).
        for (const m of stmt.methods) {
          const frame = this.pushFrame();
          this.defineInCurrentFrame("self");
          for (const param of m.parameters) {
            if (param.name === "self") continue;
            const slot = this.defineInCurrentFrame(param.name);
            (param as any).resolvedSlot = slot;
          }
          (m as any).slotCount = frame.names.length;
          for (const s of m.body.body) {
            this.resolveStmt(s);
          }
          this.popFrame();
        }
        break;
      }
      case "BreakStmt":
      case "ContinueStmt":
        break;
    }
  }
}

/**
 * Executa o passe de resolução estática de escopo sobre um programa
 * (lista de statements) ou sobre um ModuleGraph (múltiplos arquivos).
 *
 * As anotações são escritas na própria AST (nodes ganham `resolvedSlot` /
 * `resolvedSlots` / `slotCount`), consumidas pelo interpretador.
 */
export function resolveScope(program: Stmt[] | ModuleGraph): void {
  const resolver = new Resolver();
  if (Array.isArray(program)) {
    for (const stmt of program) {
      resolver.resolveStmt(stmt);
    }
  } else {
    for (const filePath of program.order) {
      const sourceFile = program.files.get(filePath);
      if (!sourceFile) continue;
      for (const stmt of sourceFile.ast) {
        resolver.resolveStmt(stmt);
      }
    }
  }
}
