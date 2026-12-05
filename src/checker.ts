import type {
  Expr,
  Stmt,
  TypeNode,
  StructDeclaration,
  FunctionDeclaration,
  EnumDeclaration,
  TraitDeclaration,
  ImplDeclaration,
  ImportDeclaration,
  Span,
  TypeParameter,
  MatchStmt,
  MatchExpr,
  MatchArm,
} from "./ast";
import { builtinEnums, isBuiltinType, successVariant } from "./stdlib";
import { registry } from "./modules/registry";
import {
  modulePath,
  nativeStructDeclaration,
  type NativeSignature,
  type NativeType,
} from "./modules/types";
import {
  type ModuleGraph,
  isLocalModule,
  resolveModuleFilePath,
} from "./loader";
import { FlexError } from "./diagnostics";

// --- Representação Interna de Tipos do TypeChecker ---
export type FlexType =
  | { kind: "Int" }
  | { kind: "Float" }
  | { kind: "String" }
  | { kind: "Bool" }
  | { kind: "Array"; elementType: FlexType }
  | { kind: "HashMap"; keyType: FlexType; valueType: FlexType }
  | { kind: "Struct"; name: string; genericArgs: FlexType[] }
  | { kind: "Enum"; name: string; genericArgs: FlexType[] }
  | { kind: "Map" }
  /**
   * Parâmetro de tipo ainda não resolvido, dentro do corpo de uma declaração
   * genérica (RFC-047 §5). Fora dela, todo TypeParam já foi substituído pelo
   * argumento concreto.
   */
  | { kind: "TypeParam"; name: string; bounds: string[] }
  /**
   * Objeto-trait (RFC-048): qualquer valor cujo tipo implemente `traitName`,
   * com o método resolvido em runtime. Distinto de `TypeParam` com bound, que
   * é resolvido em compilação e não permite coleção heterogênea.
   */
  | { kind: "Dyn"; traitName: string; genericArgs: FlexType[] }
  | { kind: "Void" }
  | { kind: "Any" }; // Usado quando falha a inferência para evitar de dar 'cascade' de erros

// Anotação de tipos produzida durante a checagem: cada nó de expressão da AST
// mapeado para o tipo que o checker inferiu para ele.
// O GoTranspiler consome esse mapa para emitir tipos concretos (ex: `[]int{...}`
// em vez de `[]any{...}`) — ver RFC-001, seção "Onde o tipo resolvido do checker é necessário".
export type TypeMap = Map<Expr, FlexType>;

// --- Ambiente de Tipos (Environment para checagem estática) ---
class TypeEnvironment {
  private variables = new Map<string, { type: FlexType; isMut: boolean; isMoved: boolean; isConst?: boolean }>();

  constructor(private enclosing?: TypeEnvironment) {}

  define(name: string, type: FlexType, isMut: boolean, isConst?: boolean): void {
    this.variables.set(name, { type, isMut, isMoved: false, isConst });
  }

  get(name: string): { type: FlexType; isMut: boolean; isMoved: boolean; isConst?: boolean } | undefined {
    if (this.variables.has(name)) {
      return this.variables.get(name)!;
    }
    if (this.enclosing) {
      return this.enclosing.get(name);
    }
    return undefined;
  }

  markMoved(name: string): void {
    if (this.variables.has(name)) {
      this.variables.get(name)!.isMoved = true;
    } else if (this.enclosing) {
      this.enclosing.markMoved(name);
    }
  }
}

// --- O Type Checker Central ---
export class TypeChecker {
  private env: TypeEnvironment = new TypeEnvironment();
  private structs: Map<string, StructDeclaration> = new Map();
  private functions: Map<string, FunctionDeclaration> = new Map();
  private enums: Map<string, EnumDeclaration> = new Map();
  private traits: Map<string, TraitDeclaration> = new Map();
  /** Superfície dos módulos nativos importados (RFC-003), por nome de tipo. */
  private nativeTypes: Map<string, NativeType> = new Map();
  /** Funções livres de módulos nativos importados (RFC-028), por nome. */
  private nativeFunctions: Map<string, NativeSignature> = new Map();
  private inScopeContext: number = 0;
  private loopDepth: number = 0;
  private typeMap: TypeMap = new Map();
  private lambdaReturnStack: (FlexType | undefined)[] = [];
  /**
   * Parâmetros de tipo visíveis no ponto atual (RFC-047). Empilhado ao entrar
   * numa declaração genérica: dentro de `struct Box<T>` / `func first<T>`, o
   * nome `T` resolve para TypeParam em vez de virar um Struct fantasma.
   */
  private typeParamScope: Map<string, string[]>[] = [];
  /** `Struct` → traits que ela implementa, para validar bounds (RFC-047 §5). */
  private traitImpls: Map<string, Set<string>> = new Map();

  /**
   * Checa o programa e devolve a anotação de tipos de cada expressão.
   * Aceita tanto uma lista de statements (arquivo único) quanto um ModuleGraph (multi-arquivo).
   * O retorno é aditivo: quem só quer validar pode continuar ignorando-o.
   */
  public check(program: Stmt[] | ModuleGraph): TypeMap {
    // Result<T, E> e Option<T> existem em todo programa, sem import e sem declaração.
    for (const builtin of builtinEnums()) {
      this.enums.set(builtin.name, builtin);
    }

    const graph: ModuleGraph = Array.isArray(program)
      ? {
          entryPath: "main.flex",
          files: new Map([
            [
              "main.flex",
              {
                filePath: "main.flex",
                ast: program,
                imports: program.filter((s): s is ImportDeclaration => s.kind === "ImportDeclaration"),
                declarations: program.filter(
                  (s) =>
                    s.kind === "StructDeclaration" ||
                    s.kind === "FunctionDeclaration" ||
                    s.kind === "EnumDeclaration" ||
                    s.kind === "TraitDeclaration" ||
                    s.kind === "ImplDeclaration",
                ),
                localDependencies: [],
              },
            ],
          ]),
          order: ["main.flex"],
        }
      : program;

    // Tabelas de declarações próprias de cada arquivo no grafo
    const fileOwnSymbols = new Map<
      string,
      {
        structs: Map<string, StructDeclaration>;
        functions: Map<string, FunctionDeclaration>;
        enums: Map<string, EnumDeclaration>;
        traits: Map<string, TraitDeclaration>;
        nativeTypes: Map<string, NativeType>;
        nativeFunctions: Map<string, NativeSignature>;
      }
    >();

    // Primeira Passagem (Pass 1 - Parte A): Registrar declarações top-level de cada arquivo
    for (const [filePath, sourceFile] of graph.files.entries()) {
      const fileStructs = new Map<string, StructDeclaration>();
      const fileFunctions = new Map<string, FunctionDeclaration>();
      const fileEnums = new Map<string, EnumDeclaration>();
      const fileTraits = new Map<string, TraitDeclaration>();
      const fileNativeTypes = new Map<string, NativeType>();
      const fileNativeFunctions = new Map<string, NativeSignature>();

      for (const stmt of sourceFile.ast) {
        if (
          (stmt.kind === "StructDeclaration" ||
            stmt.kind === "EnumDeclaration" ||
            stmt.kind === "TraitDeclaration") &&
          isBuiltinType(stmt.name)
        ) {
          throw new FlexError(
            "E2004",
            `'${stmt.name}' is a built-in type and cannot be redeclared`,
            stmt.span,
          );
        }

        if (stmt.kind === "StructDeclaration") {
          fileStructs.set(stmt.name, stmt);
        } else if (stmt.kind === "FunctionDeclaration") {
          fileFunctions.set(stmt.name, stmt);
        } else if (stmt.kind === "EnumDeclaration") {
          fileEnums.set(stmt.name, stmt);
        } else if (stmt.kind === "TraitDeclaration") {
          fileTraits.set(stmt.name, stmt);
        } else if (stmt.kind === "ImplDeclaration" && stmt.traitName) {
          // Tabela usada para validar bounds de generics (RFC-047 §5) e, adiante,
          // o dispatch dinâmico da RFC-048.
          const impls = this.traitImpls.get(stmt.structName) ?? new Set<string>();
          impls.add(stmt.traitName);
          this.traitImpls.set(stmt.structName, impls);
        } else if (stmt.kind === "ImportDeclaration") {
          if (!isLocalModule(stmt.moduleName)) {
            const path = modulePath(stmt.moduleName);
            const mod = registry.get(path);
            if (!mod) {
              throw new FlexError(
                "E4002",
                `ImportError: Module '${path}' not found`,
                stmt.span,
              );
            }
            for (const nativeType of mod.types) {
              fileStructs.set(nativeType.name, nativeStructDeclaration(nativeType));
              fileNativeTypes.set(nativeType.name, nativeType);
            }
            for (const enumDecl of mod.enums ?? []) {
              fileEnums.set(enumDecl.name, enumDecl);
            }
            for (const nativeFunc of mod.functions ?? []) {
              fileNativeFunctions.set(nativeFunc.name, nativeFunc);
            }
          }
        }
      }

      fileOwnSymbols.set(filePath, {
        structs: fileStructs,
        functions: fileFunctions,
        enums: fileEnums,
        traits: fileTraits,
        nativeTypes: fileNativeTypes,
        nativeFunctions: fileNativeFunctions,
      });
    }

    // Primeira Passagem (Pass 1 - Parte B): Montar o escopo visível de cada arquivo com base nos imports
    const fileScopes = new Map<
      string,
      {
        structs: Map<string, StructDeclaration>;
        functions: Map<string, FunctionDeclaration>;
        enums: Map<string, EnumDeclaration>;
        traits: Map<string, TraitDeclaration>;
        nativeTypes: Map<string, NativeType>;
        nativeFunctions: Map<string, NativeSignature>;
      }
    >();

    for (const [filePath, sourceFile] of graph.files.entries()) {
      const own = fileOwnSymbols.get(filePath)!;
      const visibleStructs = new Map<string, StructDeclaration>(own.structs);
      const visibleFunctions = new Map<string, FunctionDeclaration>(own.functions);
      const visibleEnums = new Map<string, EnumDeclaration>(this.enums); // Enums embutidos (Result, Option)
      for (const [k, v] of own.enums) visibleEnums.set(k, v);
      const visibleTraits = new Map<string, TraitDeclaration>(own.traits);
      const visibleNativeTypes = new Map<string, NativeType>(own.nativeTypes);
      const visibleNativeFunctions = new Map<string, NativeSignature>(own.nativeFunctions);

      for (const stmt of sourceFile.ast) {
        if (stmt.kind === "ImportDeclaration" && isLocalModule(stmt.moduleName)) {
          const targetPath = resolveModuleFilePath(filePath, stmt.moduleName, graph.files);
          const targetSymbols = fileOwnSymbols.get(targetPath);
          if (!targetSymbols) {
            throw new FlexError(
              "E4002",
              `ImportError: Module '${modulePath(stmt.moduleName)}' not found`,
              stmt.span,
            );
          }

          for (const sym of stmt.imports) {
            let found = false;
            if (targetSymbols.structs.has(sym)) {
              visibleStructs.set(sym, targetSymbols.structs.get(sym)!);
              if (targetSymbols.nativeTypes.has(sym)) {
                visibleNativeTypes.set(sym, targetSymbols.nativeTypes.get(sym)!);
              }
              found = true;
            }
            if (targetSymbols.functions.has(sym)) {
              visibleFunctions.set(sym, targetSymbols.functions.get(sym)!);
              found = true;
            }
            if (targetSymbols.enums.has(sym)) {
              visibleEnums.set(sym, targetSymbols.enums.get(sym)!);
              found = true;
            }
            if (targetSymbols.traits.has(sym)) {
              visibleTraits.set(sym, targetSymbols.traits.get(sym)!);
              found = true;
            }

            if (!found) {
              throw new FlexError(
                "E4003",
                `ImportError: Symbol '${sym}' not found in module '${modulePath(stmt.moduleName)}'`,
                stmt.span,
              );
            }
          }
        }
      }

      fileScopes.set(filePath, {
        structs: visibleStructs,
        functions: visibleFunctions,
        enums: visibleEnums,
        traits: visibleTraits,
        nativeTypes: visibleNativeTypes,
        nativeFunctions: visibleNativeFunctions,
      });
    }

    // Segunda Passagem (Pass 2): Checagem profunda na ordem topológica
    for (const filePath of graph.order) {
      const sourceFile = graph.files.get(filePath)!;
      const scope = fileScopes.get(filePath)!;

      this.structs = scope.structs;
      this.functions = scope.functions;
      this.enums = scope.enums;
      this.traits = scope.traits;
      this.nativeTypes = scope.nativeTypes;
      this.nativeFunctions = scope.nativeFunctions;

      const fileEnv = new TypeEnvironment(this.env);
      for (const stmt of sourceFile.ast) {
        this.checkStmt(stmt, fileEnv);
      }
    }

    return this.typeMap;
  }

  /** Anotação de tipos da última checagem (vazia antes de `check()` rodar). */
  public getTypeMap(): TypeMap {
    return this.typeMap;
  }

  // =========== CHECAGEM DE STATEMENTS ===========

  private checkStmt(stmt: Stmt, env: TypeEnvironment): void {
    switch (stmt.kind) {
      case "VarDeclaration": {
        // Anotação resolvida ANTES de checar o valor: alguns nós (ex: `req.json()`,
        // RFC-004) precisam saber o tipo esperado no site de chamada para resolver
        // seu próprio tipo de retorno — não dá para inferir de baixo pra cima
        // porque `json()` não tem argumento nenhum que carregue essa informação.
        const expected = stmt.typeAnnotation ? this.resolveTypeNode(stmt.typeAnnotation) : undefined;
        const valueType = this.checkExpr(stmt.value, env, expected);

        if (expected && !this.isTypeAssignable(expected, valueType)) {
          const help =
            expected.kind === "Float" && valueType.kind === "Int"
              ? "literais decimais são Float — use um literal com ponto (ex: 19.0) ou .to_float()"
              : undefined;
          throw new FlexError(
            "E2001",
            `Cannot assign value of type '${this.typeToString(valueType)}' to variable '${stmt.name}' of type '${this.typeToString(expected)}'`,
            stmt.value.span ?? stmt.span,
            help,
          );
        }
        env.define(stmt.name, expected ?? valueType, stmt.isMut);
        break;
      }

      case "ConstDeclaration": {
        const isLiteral =
          stmt.value.kind === "NumericLiteral" ||
          stmt.value.kind === "StringLiteral" ||
          stmt.value.kind === "BooleanLiteral" ||
          (stmt.value.kind === "UnaryExpr" &&
            (stmt.value.operator === "-" || stmt.value.operator === "+") &&
            stmt.value.argument.kind === "NumericLiteral");

        if (!isLiteral) {
          throw new FlexError(
            "E2034",
            "const initializer must be a literal (number, string, or boolean)",
            stmt.value.span ?? stmt.span,
            "Constantes aceitam apenas valores literais computáveis em tempo de compilação.",
          );
        }

        const expected = stmt.typeAnnotation ? this.resolveTypeNode(stmt.typeAnnotation) : undefined;
        const valueType = this.checkExpr(stmt.value, env, expected);

        if (expected && !this.isTypeAssignable(expected, valueType)) {
          throw new FlexError(
            "E2001",
            `Cannot assign value of type '${this.typeToString(valueType)}' to constant '${stmt.name}' of type '${this.typeToString(expected)}'`,
            stmt.value.span ?? stmt.span,
          );
        }

        env.define(stmt.name, expected ?? valueType, false, true);
        break;
      }

      case "ScopeStmt":
        if (stmt.deadline) {
          const deadlineType = this.checkExpr(stmt.deadline, env);
          // Idealmente exigiriamos um tipo Duration, mas por hora Int serve
          if (deadlineType.kind !== "Int" && deadlineType.kind !== "Any") {
            throw new FlexError(
              "E2026",
              `scope deadline must be an Int, got ${this.typeToString(deadlineType)}`,
              stmt.deadline.span ?? stmt.span,
            );
          }
        }
        this.inScopeContext++;
        this.checkStmt(stmt.body, env);
        this.inScopeContext--;
        break;

      case "SpawnStmt":
        if (this.inScopeContext === 0) {
          throw new FlexError(
            "E5001",
            "SyntaxError: 'spawn' can only be called inside a 'scope' block",
            stmt.span,
          );
        }
        this.checkStmt(stmt.body, env);
        break;

      case "ExpressionStatement":
        this.checkExpr(stmt.expression, env);
        break;

      case "PrintStmt":
        this.checkExpr(stmt.value, env);
        break;

      case "BlockStmt":
        const blockEnv = new TypeEnvironment(env);
        for (const s of stmt.body) {
          this.checkStmt(s, blockEnv);
        }
        break;

      case "IfStmt":
        const condType = this.checkExpr(stmt.condition, env);
        if (condType.kind !== "Bool" && condType.kind !== "Any") {
          throw new FlexError(
            "E2016",
            `If condition must be Bool, got ${this.typeToString(condType)}`,
            stmt.condition.span ?? stmt.span,
          );
        }
        this.checkStmt(stmt.consequent, env);
        if (stmt.alternate) {
          this.checkStmt(stmt.alternate, env);
        }
        break;

      case "WhileStmt":
        const wCondType = this.checkExpr(stmt.condition, env);
        if (wCondType.kind !== "Bool" && wCondType.kind !== "Any") {
          throw new FlexError(
            "E2017",
            `While condition must be Bool, got ${this.typeToString(wCondType)}`,
            stmt.condition.span ?? stmt.span,
          );
        }
        this.loopDepth++;
        try {
          this.checkStmt(stmt.body, env);
        } finally {
          this.loopDepth--;
        }
        break;

      case "ForStmt": {
        let iteratorType: FlexType;
        let indexType: FlexType = { kind: "Int" };

        if (stmt.iterable.kind === "RangeExpr") {
          const startType = this.checkExpr(stmt.iterable.start, env);
          const endType = this.checkExpr(stmt.iterable.end, env);
          if (
            (startType.kind !== "Int" && startType.kind !== "Any") ||
            (endType.kind !== "Int" && endType.kind !== "Any")
          ) {
            throw new FlexError(
              "E2018",
              "For loop bounds must be Int",
              stmt.iterable.span ?? stmt.span,
            );
          }
          iteratorType = { kind: "Int" };
          indexType = { kind: "Int" };
        } else {
          const iterableType = this.checkExpr(stmt.iterable, env);
          if (iterableType.kind === "Array") {
            iteratorType = iterableType.elementType;
            indexType = { kind: "Int" };
          } else if (iterableType.kind === "Map" || iterableType.kind === "HashMap") {
            iteratorType = iterableType.kind === "HashMap" ? iterableType.keyType : { kind: "String" };
            indexType = iterableType.kind === "HashMap" ? iterableType.valueType : { kind: "Any" };
          } else if (iterableType.kind === "Any") {
            iteratorType = { kind: "Any" };
            indexType = { kind: "Any" };
          } else {
            throw new FlexError(
              "E2033",
              `Type '${this.typeToString(iterableType)}' is not iterable`,
              stmt.iterable.span ?? stmt.span,
              "Use um Array, Map ou Range (ex: 0..10) para iterar com 'for...in'.",
            );
          }
        }

        const forEnv = new TypeEnvironment(env);
        forEnv.define(stmt.iteratorName, iteratorType, false);
        if (stmt.indexName) {
          forEnv.define(stmt.indexName, indexType, false);
        }

        this.loopDepth++;
        try {
          this.checkStmt(stmt.body, forEnv);
        } finally {
          this.loopDepth--;
        }
        break;
      }

      case "BreakStmt":
      case "ContinueStmt":
        if (this.loopDepth === 0) {
          const kw = stmt.kind === "BreakStmt" ? "break" : "continue";
          throw new FlexError(
            "E2032",
            `'${kw}' só pode ser usado dentro de laços 'for' ou 'while'`,
            stmt.span,
            "Remova o comando ou envolva-o em um laço de repetição.",
          );
        }
        break;

      case "FunctionDeclaration":
        // Registra a função local/closure para permitir Type Checking das suas chamadas mais abaixo
        this.functions.set(stmt.name, stmt);

        // Parâmetros de tipo de `func first<T>(...)` valem no corpo (RFC-047).
        this.pushTypeParams(stmt.typeParameters);
        const funcEnv = new TypeEnvironment(env);
        const retType = stmt.returnType ? this.resolveTypeNode(stmt.returnType) : { kind: "Void" } as FlexType;
        funcEnv.define("__RETURN_TYPE__", retType, false);

        for (const param of stmt.parameters) {
          funcEnv.define(param.name, this.resolveTypeNode(param.typeAnnotation), !!param.isMut);
        }
        this.checkStmt(stmt.body, funcEnv);
        this.popTypeParams();
        break;

      case "ReturnStmt":
        if (stmt.value) {
          const returnedType = this.checkExpr(stmt.value, env);
          if (this.lambdaReturnStack.length > 0) {
            this.lambdaReturnStack[this.lambdaReturnStack.length - 1] = returnedType;
            break;
          }
          const expectedReturn = env.get("__RETURN_TYPE__");
          // Valida a instanciação dos embutidos: `Result.Ok(x)` aceita qualquer x
          // (T é livre na construção), então é aqui que o T declarado é cobrado.
          if (
            expectedReturn &&
            expectedReturn.type.kind === "Enum" &&
            isBuiltinType(expectedReturn.type.name) &&
            returnedType.kind === "Enum" &&
            !this.isTypeAssignable(expectedReturn.type, returnedType)
          ) {
            throw new FlexError(
              "E2006",
              `Cannot return ${this.typeToString(returnedType)} from a function that returns ${this.typeToString(expectedReturn.type)}`,
              stmt.value?.span ?? stmt.span,
            );
          }
        }
        break;

      case "StructDeclaration":
      case "EnumDeclaration":
      case "TraitDeclaration":
        // Hookados no Pass 1
        break;

      case "ImplDeclaration":
        // `impl<T> Box<T>` / `impl<T> Trait<T> for Box<T>`: os parâmetros do bloco
        // ficam em escopo durante toda a checagem dos métodos (RFC-047 §3.1).
        this.pushTypeParams(stmt.typeParameters);
        if (stmt.traitName) {
          const trait = this.traits.get(stmt.traitName);
          if (!trait) throw new FlexError("E2027", `ReferenceError: Trait '${stmt.traitName}' not found`, stmt.span);

          // Validação da interface
          for (const tMethod of trait.methods) {
            const iMethod = stmt.methods.find((m) => m.name === tMethod.name);
            if (!iMethod)
              throw new FlexError(
                "E2002",
                `Struct '${stmt.structName}' does not implement method '${tMethod.name}' from trait '${stmt.traitName}'`,
                stmt.span,
              );
            const iParams = iMethod.parameters.filter((p) => p.name !== "self");
            if (tMethod.parameters.length !== iParams.length) {
              throw new FlexError(
                "E2028",
                `Method '${tMethod.name}' in impl does not match trait signature for parameters count`,
                stmt.span,
              );
            }
          }
        }

        // Avaliar corpo dos metodos do Impl
        for (const m of stmt.methods) {
          const mEnv = new TypeEnvironment(env);
          mEnv.define("self", { kind: "Struct", name: stmt.structName, genericArgs: [] }, true);
          for (const param of m.parameters) {
            if (param.name !== "self") {
              mEnv.define(param.name, this.resolveTypeNode(param.typeAnnotation), !!param.isMut);
            }
          }
          this.checkStmt(m.body, mEnv);
        }
        this.popTypeParams();
        break;

      case "MatchStmt":
        this.checkMatch(stmt, env, false);
        break;
    }
  }

  /**
   * Checa um `match` (statement ou expressão — RFC-050).
   *
   * Quando `isExpression` é true, o match funciona como expressão: cada braço
   * precisa produzir um valor (a última expressão do bloco) e todos os valores
   * precisam ter o mesmo tipo.
   *
   * Retorna o tipo do valor do match (só preenchido quando `isExpression`).
   */
  private checkMatch(node: MatchStmt | MatchExpr, env: TypeEnvironment, isExpression: boolean): FlexType | undefined {
    const matchValueType = this.checkExpr(node.value, env);
    if (matchValueType.kind !== "Enum" && matchValueType.kind !== "Any") {
      throw new FlexError(
        "E2029",
        `match expression must be an Enum, got ${this.typeToString(matchValueType)}`,
        node.value.span ?? node.span,
      );
    }

    const enumDeclMatch = matchValueType.kind === "Enum" ? this.enums.get(matchValueType.name) : undefined;
    const coveredVariants = new Set<string>();
    let hasWildcard = false;
    const armValueTypes: FlexType[] = [];

    for (const arm of node.arms) {
      if (arm.pattern === "wildcard") {
        // RFC-050 §3.1: `_` não tem binding (não há payload) nem variante.
        // Um wildcard com guard não conta para exaustividade (mesmo critério
        // dos variantes com guard): só o `_` sem guard satisfaz a cobertura.
        if (!arm.guard) {
          hasWildcard = true;
        }
        const armEnv = new TypeEnvironment(env);
        if (arm.guard) {
          this.checkExpr(arm.guard, armEnv);
        }
        if (isExpression) {
          armValueTypes.push(this.checkMatchArmExpression(arm, armEnv, node));
        } else {
          this.checkStmt(arm.body, armEnv);
        }
        continue;
      }

      const enumName = arm.enumName;
      const variantName = arm.variantName;
      if (enumName === undefined || variantName === undefined) {
        throw new FlexError(
          "E1001",
          "SyntaxError: variant pattern requires enum and variant names",
          arm.span ?? node.span,
        );
      }

      if (enumDeclMatch && enumName !== enumDeclMatch.name) {
        throw new FlexError(
          "E2030",
          `match arm is for enum '${enumName}', but matching on '${enumDeclMatch.name}'`,
          arm.span ?? node.span,
        );
      }
      const eDecl = this.enums.get(enumName);
      if (!eDecl) throw new FlexError("E2027", `ReferenceError: Enum '${enumName}' not found`, arm.span ?? node.span);
      const variant = eDecl.variants.find((v) => v.name === variantName);
      if (!variant) throw new FlexError("E2014", `ReferenceError: Variant '${variantName}' not found`, arm.span ?? node.span);

      const payloadTypes = variant.payload || [];
      if (payloadTypes.length !== arm.binders.length) {
        throw new FlexError(
          "E2031",
          `Match arm binds ${arm.binders.length} variables, but variant '${variantName}' has ${payloadTypes.length} fields`,
          arm.span ?? node.span,
        );
      }

      // Os binders recebem o payload já com T/E trocados pelos tipos concretos
      // da instanciação sendo casada (ex: Result<Int, String> -> Ok(v): Int).
      const armSubst = this.genericSubst(
        eDecl,
        matchValueType.kind === "Enum" ? matchValueType.genericArgs : [],
      );
      const armEnv = new TypeEnvironment(env);
      for (let i = 0; i < arm.binders.length; i++) {
        armEnv.define(arm.binders[i], this.resolveTypeNode(payloadTypes[i], armSubst), false);
      }

      // RFC-050 §3.2: o guard é avaliado depois do binding e tem os binders
      // disponíveis na condição.
      if (arm.guard) {
        this.checkExpr(arm.guard, armEnv);
      }

      if (isExpression) {
        armValueTypes.push(this.checkMatchArmExpression(arm, armEnv, node));
      } else {
        this.checkStmt(arm.body, armEnv);
      }

      // Guards não contam para exaustividade (RFC-050 §3.2).
      if (!arm.guard) {
        coveredVariants.add(variantName);
      }
    }

    // Checagem de exaustividade (RFC-050 §3.1/§3.2)
    if (enumDeclMatch) {
      const variantNames = enumDeclMatch.variants.map((v) => v.name);
      if (hasWildcard) {
        // O wildcard precisa ser o último braço (o parser garante) e só é
        // válido se ainda houver variante não coberta por braços sem guard.
        if (coveredVariants.size >= variantNames.length) {
          throw new FlexError(
            "E2032",
            "`_` is unreachable: the match is already exhaustive without the wildcard",
            node.span,
          );
        }
      } else {
        const missing = variantNames.filter((v) => !coveredVariants.has(v));
        if (missing.length > 0) {
          // Guards não contam para exaustividade (RFC-050 §3.2): se algum
          // braço tem guard, o match exige um wildcard `_`.
          if (node.arms.some((a) => a.guard)) {
            throw new FlexError(
              "E2038",
              "match requires a wildcard '_' arm: guards do not count for exhaustiveness",
              node.span,
            );
          }
          throw new FlexError(
            "E2003",
            `match is not exhaustive, missing variant '${missing[0]}'`,
            node.span,
          );
        }
      }
    }

    if (isExpression) {
      if (armValueTypes.length === 0) {
        throw new FlexError(
          "E2034",
          "match as expression requires at least one arm",
          node.span,
        );
      }
      for (let i = 1; i < armValueTypes.length; i++) {
        // Comparação completa do FlexType (kind, nomes de struct/enum e
        // parâmetros genéricos/elementos), não só do `kind`.
        if (!this.isTypeAssignable(armValueTypes[0]!, armValueTypes[i]!)) {
          throw new FlexError(
            "E2035",
            `match arms must produce the same type: arm 0 produces ${this.typeToString(armValueTypes[0]!)} but arm ${i} produces ${this.typeToString(armValueTypes[i]!)}`,
            node.span,
          );
        }
      }
      return armValueTypes[0]!;
    }
    return undefined;
  }

  /**
   * Valida o corpo de um braço de um `match` usado como expressão (RFC-050 §3.3).
   * O valor do braço é a última expressão do bloco; `return` dentro do braço é
   * erro, porque retornaria da função envolvente, não do braço.
   */
  private checkMatchArmExpression(arm: MatchArm, armEnv: TypeEnvironment, node: MatchStmt | MatchExpr): FlexType {
    this.assertMatchArmHasNoReturn(arm);
    for (const s of arm.body.body) {
      this.checkStmt(s, armEnv);
    }
    const last = arm.body.body[arm.body.body.length - 1];
    if (!last || last.kind !== "ExpressionStatement") {
      throw new FlexError(
        "E2036",
        "Match arm in an expression match must end with an expression (the arm's value)",
        arm.span ?? node.span,
      );
    }
    return this.checkExpr(last.expression, armEnv);
  }

  /**
   * `return` dentro de um braço de `match` de expressão é rejeitado: ele
   * interromperia a função envolvente, não o braço.
   */
  private assertMatchArmHasNoReturn(arm: MatchArm): void {
    if (this.stmtContainsReturn(arm.body.body)) {
      throw new FlexError(
        "E2037",
        "return is not allowed inside a match arm when the match is used as an expression (it would return from the enclosing function)",
        arm.span ?? arm.body.span,
      );
    }
  }

  /** Percorre os statements procurando um `return`. */
  private stmtContainsReturn(stmts: Stmt[]): boolean {
    for (const stmt of stmts) {
      if (this.stmtContainsReturnStmt(stmt)) {
        return true;
      }
    }
    return false;
  }

  private stmtContainsReturnStmt(stmt: Stmt): boolean {
    switch (stmt.kind) {
      case "ReturnStmt":
        return true;
      case "BlockStmt":
        return this.stmtContainsReturn(stmt.body);
      case "IfStmt": {
        if (this.stmtContainsReturn(stmt.consequent.body)) {
          return true;
        }
        if (stmt.alternate) {
          if (stmt.alternate.kind === "BlockStmt") {
            if (this.stmtContainsReturn(stmt.alternate.body)) {
              return true;
            }
          } else if (this.stmtContainsReturnStmt(stmt.alternate)) {
            return true;
          }
        }
        return false;
      }
      case "WhileStmt":
        return this.stmtContainsReturn(stmt.body.body);
      case "MatchStmt":
        for (const s of stmt.arms) {
          if (this.stmtContainsReturn(s.body.body)) {
            return true;
          }
        }
        return false;
      case "ScopeStmt":
        return this.stmtContainsReturn(stmt.body.body);
      default:
        return false;
    }
  }

  // =========== CHECAGEM DE EXPRESSÕES ===========

  /**
   * @param expected tipo esperado pelo contexto que envolve `expr` (hoje só
   *                  populado por `VarDeclaration` com anotação). A grande
   *                  maioria dos casos de `inferExpr` ignora esse parâmetro —
   *                  só quem precisa dele (o `req.json()` do RFC-004, via `TryExpr`
   *                  e `CallExpr`) o consome.
   */
  private checkExpr(expr: Expr, env: TypeEnvironment, expected?: FlexType): FlexType {
    const type = this.inferExpr(expr, env, expected);
    this.typeMap.set(expr, type);
    return type;
  }

  private inferExpr(expr: Expr, env: TypeEnvironment, expected?: FlexType): FlexType {
    switch (expr.kind) {
      case "NumericLiteral":
        if (expected?.kind === "Float") {
          return { kind: "Float" };
        }
        return expr.isFloat ? { kind: "Float" } : { kind: "Int" };
      case "BooleanLiteral":
        return { kind: "Bool" };
      case "StringLiteral":
        return { kind: "String" };
      case "StringInterpolationExpr":
        for (const part of expr.parts) {
          if (typeof part !== "string") {
            this.checkExpr(part, env);
          }
        }
        return { kind: "String" };

      case "Identifier": {
        const varInfo = env.get(expr.symbol);
        if (varInfo) {
          if (varInfo.isMoved) {
            throw new FlexError("E3002", `Use-after-send of moved variable '${expr.symbol}'`, expr.span);
          }
          return varInfo.type;
        }

        if (this.functions.has(expr.symbol)) {
          return { kind: "Any" };
        }

        throw new FlexError("E2011", `ReferenceError: Identifier '${expr.symbol}' not found`, expr.span);
      }

      case "BinaryExpr": {
        let leftType = this.checkExpr(expr.left, env, expected);
        let rightType = this.checkExpr(expr.right, env, expected);

        // Promoção de literais numéricos untyped (RFC-013 §4.3)
        if (leftType.kind === "Float" && rightType.kind === "Int") {
          if (
            expr.right.kind === "NumericLiteral" ||
            (expr.right.kind === "UnaryExpr" && expr.right.argument.kind === "NumericLiteral")
          ) {
            rightType = { kind: "Float" };
            this.typeMap.set(expr.right, rightType);
          }
        } else if (leftType.kind === "Int" && rightType.kind === "Float") {
          if (
            expr.left.kind === "NumericLiteral" ||
            (expr.left.kind === "UnaryExpr" && expr.left.argument.kind === "NumericLiteral")
          ) {
            leftType = { kind: "Float" };
            this.typeMap.set(expr.left, leftType);
          }
        }

        // Operador módulo (%) só aceita Int (RFC-013 §4.6)
        if (expr.operator === "%") {
          if (leftType.kind === "Float" || rightType.kind === "Float") {
            throw new FlexError(
              "E2010",
              "Operator % is not supported for Float. Use to_int()",
              expr.span,
              "converta para Int usando .to_int()",
            );
          }
          if (
            (leftType.kind !== "Int" && leftType.kind !== "Any") ||
            (rightType.kind !== "Int" && rightType.kind !== "Any")
          ) {
            throw new FlexError(
              "E2010",
              `Operator % requires Ints, got ${this.typeToString(leftType)} and ${this.typeToString(rightType)}`,
              expr.span,
            );
          }
          return { kind: "Int" };
        }

        // Comparações relacionais e de igualdade
        if (["==", "!=", "<", "<=", ">", ">="].includes(expr.operator)) {
          if (
            (leftType.kind === "Float" && rightType.kind === "Int") ||
            (leftType.kind === "Int" && rightType.kind === "Float")
          ) {
            throw new FlexError(
              "E2009",
              `Operator ${expr.operator} requires operands of the same type (${this.typeToString(leftType)} and ${this.typeToString(rightType)})`,
              expr.span,
            );
          }
          return { kind: "Bool" };
        }

        // Operadores matemáticos (+, -, *, /)
        if (leftType.kind === "Float" && rightType.kind === "Float") {
          return { kind: "Float" };
        }
        if (leftType.kind === "Int" && rightType.kind === "Int") {
          return { kind: "Int" };
        }
        if (leftType.kind === "Any") {
          return rightType.kind === "Float"
            ? { kind: "Float" }
            : rightType.kind === "Int"
              ? { kind: "Int" }
              : { kind: "Any" };
        }
        if (rightType.kind === "Any") {
          return leftType.kind === "Float"
            ? { kind: "Float" }
            : leftType.kind === "Int"
              ? { kind: "Int" }
              : { kind: "Any" };
        }
        throw new FlexError(
          "E2009",
          `Operator ${expr.operator} requires operands of the same type (${this.typeToString(leftType)} and ${this.typeToString(rightType)})`,
          expr.span,
        );
      }

      case "LogicalExpr":
        this.checkExpr(expr.left, env);
        this.checkExpr(expr.right, env);
        return { kind: "Bool" };

      case "UnaryExpr": {
        const uType = this.checkExpr(expr.argument, env, expected);
        if (expr.operator === "!" && uType.kind !== "Bool") {
          throw new FlexError("E2023", "! operator requires Bool", expr.span);
        }
        if (expr.operator === "-") {
          if (uType.kind !== "Int" && uType.kind !== "Float" && uType.kind !== "Any") {
            throw new FlexError("E2023", "- operator requires Int or Float", expr.span);
          }
        }
        return uType;
      }

      case "ArrayLiteral": {
        if (expr.elements.length === 0) {
          return {
            kind: "Array",
            elementType: expected?.kind === "Array" ? expected.elementType : { kind: "Any" },
          };
        }
        const hint = expected?.kind === "Array" ? expected.elementType : undefined;

        // Com um tipo esperado (`let xs: [dyn Shape] = [...]`), cada elemento é
        // checado contra ele e o array assume esse tipo. É o que permite coleção
        // heterogênea de objeto-trait (RFC-048 §3.1) — sem o contexto, o array
        // assumiria o tipo do primeiro elemento e recusaria os demais.
        if (hint) {
          for (const [i, element] of expr.elements.entries()) {
            const elementType = this.checkExpr(element, env, hint);
            if (!this.isTypeAssignable(hint, elementType)) {
              throw new FlexError(
                "E2021",
                `Array element ${i + 1} must be ${this.typeToString(hint)}, got ${this.typeToString(elementType)}`,
                element.span ?? expr.span,
              );
            }
          }
          return { kind: "Array", elementType: hint };
        }

        const firstType = this.checkExpr(expr.elements[0], env);
        // Sem tipo esperado, o array assume o tipo do primeiro elemento.
        for (let i = 1; i < expr.elements.length; i++) {
          const nextType = this.checkExpr(expr.elements[i], env);
          if (!this.isTypeAssignable(firstType, nextType)) {
            throw new FlexError("E2021", "Array elements must be of the same type", expr.span);
          }
        }
        return { kind: "Array", elementType: firstType };
      }

      case "IndexExpr": {
        const arrType = this.checkExpr(expr.object, env);
        if (arrType.kind !== "Array" && arrType.kind !== "Any") {
          throw new FlexError("E2020", `Cannot index into type ${this.typeToString(arrType)}`, expr.span);
        }
        const idxType = this.checkExpr(expr.index, env);
        if (idxType.kind !== "Int")
          throw new FlexError("E2019", "Array index must be Int", expr.index.span ?? expr.span);
        return arrType.kind === "Array" ? arrType.elementType : { kind: "Any" };
      }

      case "StructExpr": {
        const decl = this.structs.get(expr.structName);
        // Structs de módulos nativos têm convenções próprias (campos opcionais,
        // valores `Any`), e checá-las aqui mudaria o contrato de 25 módulos já
        // publicados. A checagem de campo vale para structs do usuário.
        if (!decl || this.nativeTypes.has(expr.structName)) {
          for (const prop of expr.properties) this.checkExpr(prop.value, env);
          return { kind: "Struct", name: expr.structName, genericArgs: [] };
        }

        const paramNames = this.declTypeParamNames(decl);
        // Inferência dos argumentos de tipo a partir dos valores dos campos:
        // `Box { value: 42 }` → T=Int; `Page { items: [1,2] }` → T=Int, via
        // unificação estrutural (cobre `[T]`, `Box<T>`, aninhados) — §3.3.
        const declParams: TypeParameter[] =
          decl.typeParameters ?? paramNames.map((n) => ({ name: n, bounds: [] }));
        const subst = new Map<string, FlexType>();
        const valueTypes = new Map<string, FlexType>();

        for (const prop of expr.properties) {
          const valueType = this.checkExpr(prop.value, env);
          valueTypes.set(prop.name, valueType);
          const field = decl.properties.find((f) => f.name === prop.name);
          if (field && declParams.length > 0) {
            this.unifyTypeParams(field.typeAnnotation, valueType, declParams, subst);
          }
        }

        const genericArgs = paramNames.map((n) => subst.get(n) ?? ({ kind: "Any" } as FlexType));
        paramNames.forEach((n, i) => {
          if (!subst.has(n)) subst.set(n, genericArgs[i]!);
        });

        // Campo declarado mas ausente / inexistente na struct
        for (const prop of expr.properties) {
          const field = decl.properties.find((f) => f.name === prop.name);
          if (!field) {
            throw new FlexError(
              "E2042",
              `Struct '${expr.structName}' has no field '${prop.name}'`,
              prop.span ?? expr.span,
            );
          }
          const expected = this.resolveTypeNode(field.typeAnnotation, subst);
          const actual = valueTypes.get(prop.name);
          // Sem tipo inferido para o valor, não há o que cobrar: reportar aqui
          // produziria erro em código correto.
          if (actual && !this.isTypeAssignable(expected, actual)) {
            throw new FlexError(
              "E2043",
              `Field '${prop.name}' of '${expr.structName}' expects ${this.typeToString(expected)}, got ${this.typeToString(actual)}`,
              prop.span ?? expr.span,
            );
          }
        }

        this.checkBounds(decl.typeParameters, genericArgs, `'${expr.structName}'`, expr.span);
        return { kind: "Struct", name: expr.structName, genericArgs };
      }

      case "MapLiteral":
        for (const prop of expr.properties) {
          this.checkExpr(prop.value, env);
        }
        return { kind: "Map" };

      case "MemberExpr":
        if (expr.object.kind === "Identifier" && this.enums.has(expr.object.symbol)) {
          const enumName = expr.object.symbol;
          const variantName = expr.property;
          const enumDecl = this.enums.get(enumName)!;
          const variant = enumDecl.variants.find((v) => v.name === variantName);
          if (!variant)
            throw new FlexError("E2014", `Variant '${variantName}' not found in enum '${enumName}'`, expr.span);

          if (variant.payload && variant.payload.length > 0) {
            throw new FlexError(
              "E2015",
              `Variant '${variantName}' expects ${variant.payload.length} arguments, got 0`,
              expr.span,
            );
          }
          // Variante sem payload (ex: Option.None) não diz nada sobre T.
          return {
            kind: "Enum",
            name: enumName,
            genericArgs: (enumDecl.typeParams ?? []).map(() => ({ kind: "Any" }) as FlexType),
          };
        }
        // Registra o tipo do OBJETO no TypeMap: o transpiler precisa saber se é
        // um struct do usuário para decidir a capitalização do campo em Go
        // (json.Marshal/Unmarshal só enxerga campo exportado — RFC-004).
        const objectType = this.checkExpr(expr.object, env);

        // Acesso a campo de struct do usuário: resolve o tipo declarado,
        // substituindo os parâmetros de tipo pela instanciação (RFC-047 §5).
        if (objectType.kind === "Struct") {
          const decl = this.structs.get(objectType.name);
          const field = decl?.properties.find((f) => f.name === expr.property);
          if (decl && field) {
            const subst = this.structSubst(decl, objectType.genericArgs);
            return this.resolveTypeNode(field.typeAnnotation, subst);
          }
        }
        return { kind: "Any" };

      case "CallExpr": {
        if (
          expr.caller.kind === "MemberExpr" &&
          expr.caller.object.kind === "Identifier" &&
          this.enums.has(expr.caller.object.symbol)
        ) {
          const enumName = expr.caller.object.symbol;
          const variantName = expr.caller.property;

          const enumDecl = this.enums.get(enumName)!;
          const variant = enumDecl.variants.find((v) => v.name === variantName);
          if (!variant)
            throw new FlexError("E2014", `Variant '${variantName}' not found in enum '${enumName}'`, expr.span);

          const payloadTypes = variant.payload || [];
          if (payloadTypes.length !== expr.args.length) {
            throw new FlexError(
              "E2015",
              `Variant '${variantName}' expects ${payloadTypes.length} arguments, got ${expr.args.length}`,
              expr.span,
            );
          }

          // Na construção, os parâmetros de tipo ainda são livres: qualquer
          // argumento serve para T/E, e é dele que a instanciação é inferida.
          const freeSubst = this.genericSubst(enumDecl, []);
          const argTypes: FlexType[] = [];
          for (let i = 0; i < expr.args.length; i++) {
            const argType = this.checkExpr(expr.args[i], env);
            argTypes.push(argType);
            const expectedType = this.resolveTypeNode(payloadTypes[i], freeSubst);
            if (!this.isTypeAssignable(expectedType, argType)) {
              throw new FlexError(
                "E2032",
                `Argument ${i + 1} of variant '${variantName}' must be ${this.typeToString(expectedType)}, got ${this.typeToString(argType)}`,
                expr.args[i]?.span ?? expr.span,
              );
            }
          }
          return {
            kind: "Enum",
            name: enumName,
            genericArgs: this.inferGenericArgs(enumDecl, payloadTypes, argTypes),
          };
        }

        if (expr.caller.kind === "Identifier") {
          if (expr.caller.symbol === "parse_int") {
            if (expr.args.length !== 1) {
              throw new FlexError("E2012", "parse_int expects 1 argument", expr.span);
            }
            this.checkExpr(expr.args[0], env);
            return {
              kind: "Enum",
              name: "Result",
              genericArgs: [{ kind: "Int" }, { kind: "String" }],
            };
          }
          if (expr.caller.symbol === "parse_float") {
            if (expr.args.length !== 1) {
              throw new FlexError("E2012", "parse_float expects 1 argument", expr.span);
            }
            this.checkExpr(expr.args[0], env);
            return {
              kind: "Enum",
              name: "Result",
              genericArgs: [{ kind: "Float" }, { kind: "String" }],
            };
          }

          const nativeFn = this.nativeFunctions.get(expr.caller.symbol);
          if (nativeFn) {
            const expectedArity = nativeFn.arity ?? 0;
            if (expr.args.length !== expectedArity) {
              throw new FlexError(
                "E2012",
                `Function '${nativeFn.name}' expects ${expectedArity} arguments, got ${expr.args.length}`,
                expr.span,
              );
            }
            for (let i = 0; i < expr.args.length; i++) {
              this.checkExpr(expr.args[i], env);
            }
            return nativeFn.returns;
          }

          const func = this.functions.get(expr.caller.symbol);
          if (!func) {
            const struct = this.structs.get(expr.caller.symbol);
            if (struct) {
              return { kind: "Struct", name: struct.name, genericArgs: [] };
            }
            // Caso não ache, pode ser uma variável tipo closure/função (que ainda não modelamos forte)
            // mas para funções nomeadas, falhamos.
            const varType = env.get(expr.caller.symbol);
            if (varType) return { kind: "Any" }; // closure call

            throw new FlexError(
              "E2011",
              `Function or Struct '${expr.caller.symbol}' not found`,
              expr.caller.span ?? expr.span,
            );
          }

          if (func.parameters.length !== expr.args.length) {
            throw new FlexError(
              "E2012",
              `Function '${func.name}' expects ${func.parameters.length} arguments, got ${expr.args.length}`,
              expr.span,
            );
          }

          // Função genérica: T é inferido dos argumentos no site de chamada
          // (RFC-047 §3.3) e substituído no retorno.
          const fnParams = func.typeParameters ?? [];
          const subst = new Map<string, FlexType>();
          const argTypes: FlexType[] = [];

          for (let i = 0; i < expr.args.length; i++) {
            const argType = this.checkExpr(expr.args[i], env);
            argTypes.push(argType);
            if (fnParams.length > 0) {
              this.unifyTypeParams(func.parameters[i]!.typeAnnotation, argType, fnParams, subst);
            }
          }

          for (let i = 0; i < expr.args.length; i++) {
            const paramType = this.resolveTypeNode(func.parameters[i]!.typeAnnotation, subst);
            const argType = argTypes[i]!;
            if (!this.isTypeAssignable(paramType, argType)) {
              throw new FlexError(
                "E2013",
                `Argument ${i + 1} of function '${func.name}' must be ${this.typeToString(paramType)}, got ${this.typeToString(argType)}`,
                expr.args[i]?.span ?? expr.span,
              );
            }
          }

          if (fnParams.length > 0) {
            this.checkBounds(
              fnParams,
              fnParams.map((tp) => subst.get(tp.name) ?? ({ kind: "Any" } as FlexType)),
              `'${func.name}'`,
              expr.span,
            );
          }

          if (func.returnType) {
            return this.resolveTypeNode(func.returnType, subst);
          }
          return { kind: "Void" };
        }

        if (expr.caller.kind === "MemberExpr") {
          const caller = expr.caller;
          // Channel é primitivo da linguagem (não vem de import): `send` move o
          // valor, e `recv` devolve o tipo do canal — semânticas que uma
          // assinatura de módulo nativo não expressa.
          if (
            caller.object.kind === "Identifier" &&
            caller.object.symbol === "Channel" &&
            caller.property === "new"
          ) {
            const genericArgs =
              expected && expected.kind === "Struct" && expected.name === "Channel"
                ? expected.genericArgs
                : [{ kind: "Any" } as FlexType];
            return { kind: "Struct", name: "Channel", genericArgs };
          }

          // `req.json()` (RFC-004): o `T` de `Result<T, String>` não vem de
          // nenhum argumento (a chamada não tem argumento nenhum) — só do
          // contexto (`let body: T = req.json()?;`). Por isso é tratado à parte
          // da tabela genérica de `NativeSignature`, que não modela retorno
          // dependente do site de chamada.
          if (caller.property === "json" && expr.args.length === 0) {
            const objType = this.checkExpr(caller.object, env);
            if (objType.kind === "Struct" && objType.name === "Request") {
              let payloadType: FlexType = { kind: "Any" };
              if (expected) {
                if (
                  expected.kind === "Enum" &&
                  expected.name === "Result" &&
                  expected.genericArgs[0]
                ) {
                  payloadType = expected.genericArgs[0];
                } else if (expected.kind !== "Void") {
                  payloadType = expected;
                }
              }
              return {
                kind: "Enum",
                name: "Result",
                genericArgs: [payloadType, { kind: "String" }],
              };
            }
          }

          // Construtor estático de HashMap (RFC-023)
          if (caller.object.kind === "Identifier" && caller.object.symbol === "HashMap") {
            if (caller.property === "new") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "HashMap.new expects 0 arguments", expr.span);
              if (expected && expected.kind === "HashMap") {
                return expected;
              }
              return { kind: "HashMap", keyType: { kind: "Any" }, valueType: { kind: "Any" } };
            }
            if (caller.property === "from") {
              if (expr.args.length !== 1)
                throw new FlexError("E2012", "HashMap.from expects 1 argument", expr.span);
              this.checkExpr(expr.args[0], env);
              if (expected && expected.kind === "HashMap") {
                return expected;
              }
              return { kind: "HashMap", keyType: { kind: "String" }, valueType: { kind: "Any" } };
            }
            throw new FlexError(
              "E2024",
              `Static method '${caller.property}' not found on HashMap`,
              expr.span,
            );
          }

          // Construtor estático de módulo nativo: `Server.new(...)`
          if (caller.object.kind === "Identifier") {
            const staticSig = this.nativeTypes
              .get(caller.object.symbol)
              ?.statics?.find((s) => s.name === caller.property);
            if (staticSig) {
              return this.checkNativeCall(
                `${caller.object.symbol}.${staticSig.name}`,
                staticSig,
                expr.args,
                env,
                expr.span,
              );
            }
          }

          const callerType = this.checkExpr(caller.object, env);
          if (callerType.kind === "Int") {
            if (caller.property === "to_string") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_string expects 0 arguments", expr.span);
              return { kind: "String" };
            }
            if (caller.property === "to_float") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_float expects 0 arguments", expr.span);
              return { kind: "Float" };
            }
            if (caller.property === "to_int") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_int expects 0 arguments", expr.span);
              return { kind: "Int" };
            }
            throw new FlexError(
              "E2024",
              `Method '${caller.property}' not found on type Int`,
              expr.span,
            );
          }
          if (callerType.kind === "Float") {
            if (caller.property === "to_string") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_string expects 0 arguments", expr.span);
              return { kind: "String" };
            }
            if (caller.property === "to_int") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_int expects 0 arguments", expr.span);
              return { kind: "Int" };
            }
            if (caller.property === "to_float") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_float expects 0 arguments", expr.span);
              return { kind: "Float" };
            }
            throw new FlexError(
              "E2024",
              `Method '${caller.property}' not found on type Float`,
              expr.span,
            );
          }
          if (callerType.kind === "Bool") {
            if (caller.property === "to_string") {
              if (expr.args.length !== 0)
                throw new FlexError("E2012", "to_string expects 0 arguments", expr.span);
              return { kind: "String" };
            }
            throw new FlexError(
              "E2024",
              `Method '${caller.property}' not found on type Bool`,
              expr.span,
            );
          }
          if (callerType.kind === "String") {
            const prop = caller.property;
            switch (prop) {
              case "len":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "len expects 0 arguments", expr.span);
                return { kind: "Int" };
              case "contains":
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "contains expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env);
                return { kind: "Bool" };
              case "starts_with":
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "starts_with expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env);
                return { kind: "Bool" };
              case "ends_with":
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "ends_with expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env);
                return { kind: "Bool" };
              case "to_upper":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "to_upper expects 0 arguments", expr.span);
                return { kind: "String" };
              case "to_lower":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "to_lower expects 0 arguments", expr.span);
                return { kind: "String" };
              case "trim":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "trim expects 0 arguments", expr.span);
                return { kind: "String" };
              case "split":
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "split expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env);
                return { kind: "Array", elementType: { kind: "String" } };
              case "replace":
                if (expr.args.length !== 2)
                  throw new FlexError("E2012", "replace expects 2 arguments", expr.span);
                this.checkExpr(expr.args[0], env);
                this.checkExpr(expr.args[1], env);
                return { kind: "String" };
              case "substring":
                if (expr.args.length !== 2)
                  throw new FlexError("E2012", "substring expects 2 arguments", expr.span);
                this.checkExpr(expr.args[0], env);
                this.checkExpr(expr.args[1], env);
                return { kind: "String" };
              case "index_of":
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "index_of expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env);
                return { kind: "Enum", name: "Option", genericArgs: [{ kind: "Int" }] };
              default:
                throw new FlexError(
                  "E2024",
                  `Method '${prop}' not found on type String`,
                  expr.span,
                );
            }
          }
          if (callerType.kind === "Array") {
            const prop = caller.property;
            const elemType = callerType.elementType;

            const checkMut = () => {
              let root: Expr = caller.object;
              while (root.kind === "MemberExpr" || root.kind === "IndexExpr") {
                root = (root as any).object;
              }
              if (root.kind === "Identifier") {
                const rootData = env.get(root.symbol);
                if (rootData && !rootData.isMut) {
                  throw new FlexError(
                    "E3001",
                    `Cannot call mutating method '${prop}' on immutable variable '${root.symbol}'`,
                    expr.span,
                    "Declare a variável como mutável com 'let mut'."
                  );
                }
              }
            };

            switch (prop) {
              case "len":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "len expects 0 arguments", expr.span);
                return { kind: "Int" };
              case "is_empty":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "is_empty expects 0 arguments", expr.span);
                return { kind: "Bool" };
              case "contains": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "contains expects 1 argument", expr.span);
                const argType = this.checkExpr(expr.args[0], env, elemType);
                if (!this.isTypeAssignable(elemType, argType)) {
                  throw new FlexError(
                    "E2009",
                    `Type mismatch: cannot check if Array<${this.typeToString(elemType)}> contains ${this.typeToString(argType)}`,
                    expr.args[0].span ?? expr.span,
                  );
                }
                return { kind: "Bool" };
              }
              case "slice": {
                if (expr.args.length !== 2)
                  throw new FlexError("E2012", "slice expects 2 arguments", expr.span);
                const sType = this.checkExpr(expr.args[0], env);
                const eType = this.checkExpr(expr.args[1], env);
                if (sType.kind !== "Int" && sType.kind !== "Any") {
                  throw new FlexError("E2009", `slice start bound must be Int, got ${this.typeToString(sType)}`, expr.args[0].span ?? expr.span);
                }
                if (eType.kind !== "Int" && eType.kind !== "Any") {
                  throw new FlexError("E2009", `slice end bound must be Int, got ${this.typeToString(eType)}`, expr.args[1].span ?? expr.span);
                }
                return callerType;
              }
              case "concat": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "concat expects 1 argument", expr.span);
                const otherType = this.checkExpr(expr.args[0], env);
                if (otherType.kind !== "Array" && otherType.kind !== "Any") {
                  throw new FlexError("E2009", `concat expects Array, got ${this.typeToString(otherType)}`, expr.args[0].span ?? expr.span);
                }
                return callerType;
              }
              case "push": {
                checkMut();
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "push expects 1 argument", expr.span);
                const itemType = this.checkExpr(expr.args[0], env, elemType);
                if (!this.isTypeAssignable(elemType, itemType)) {
                  throw new FlexError(
                    "E2009",
                    `Type mismatch: cannot push ${this.typeToString(itemType)} to Array<${this.typeToString(elemType)}>`,
                    expr.args[0].span ?? expr.span,
                  );
                }
                return { kind: "Void" };
              }
              case "pop": {
                checkMut();
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "pop expects 0 arguments", expr.span);
                return { kind: "Enum", name: "Option", genericArgs: [elemType] };
              }
              case "sort": {
                checkMut();
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "sort expects 0 arguments", expr.span);
                return { kind: "Void" };
              }
              case "find": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "find expects 1 argument", expr.span);
                this.checkHigherOrderArg(expr.args[0], elemType, env);
                return { kind: "Enum", name: "Option", genericArgs: [elemType] };
              }
              case "filter": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "filter expects 1 argument", expr.span);
                this.checkHigherOrderArg(expr.args[0], elemType, env);
                return callerType;
              }
              case "for_each": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "for_each expects 1 argument", expr.span);
                this.checkHigherOrderArg(expr.args[0], elemType, env);
                return { kind: "Void" };
              }
              case "map": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "map expects 1 argument", expr.span);
                const returnType = this.checkHigherOrderArg(expr.args[0], elemType, env);
                return { kind: "Array", elementType: returnType ?? { kind: "Any" } };
              }
              default:
                throw new FlexError(
                  "E2024",
                  `Method '${prop}' not found on type Array`,
                  expr.span,
                );
            }
          }
          if (callerType.kind === "HashMap" || callerType.kind === "Map") {
            const keyType = callerType.kind === "HashMap" ? callerType.keyType : { kind: "String" } as FlexType;
            const valueType = callerType.kind === "HashMap" ? callerType.valueType : { kind: "Any" } as FlexType;
            const prop = caller.property;

            const checkMut = () => {
              let root: Expr = caller.object;
              while (root.kind === "MemberExpr" || root.kind === "IndexExpr") {
                root = (root as any).object;
              }
              if (root.kind === "Identifier") {
                const rootData = env.get(root.symbol);
                if (rootData && !rootData.isMut) {
                  throw new FlexError(
                    "E3001",
                    `Cannot call mutating method '${prop}' on immutable variable '${root.symbol}'`,
                    expr.span,
                    "Declare a variável como mutável com 'let mut'."
                  );
                }
              }
            };

            switch (prop) {
              case "len":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "len expects 0 arguments", expr.span);
                return { kind: "Int" };
              case "is_empty":
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "is_empty expects 0 arguments", expr.span);
                return { kind: "Bool" };
              case "get": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "get expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env, keyType);
                return { kind: "Enum", name: "Option", genericArgs: [valueType] };
              }
              case "set": {
                checkMut();
                if (expr.args.length !== 2)
                  throw new FlexError("E2012", "set expects 2 arguments", expr.span);
                this.checkExpr(expr.args[0], env, keyType);
                this.checkExpr(expr.args[1], env, valueType);
                return { kind: "Void" };
              }
              case "remove": {
                checkMut();
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "remove expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env, keyType);
                return { kind: "Enum", name: "Option", genericArgs: [valueType] };
              }
              case "contains_key": {
                if (expr.args.length !== 1)
                  throw new FlexError("E2012", "contains_key expects 1 argument", expr.span);
                this.checkExpr(expr.args[0], env, keyType);
                return { kind: "Bool" };
              }
              case "keys": {
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "keys expects 0 arguments", expr.span);
                return { kind: "Array", elementType: keyType };
              }
              case "values": {
                if (expr.args.length !== 0)
                  throw new FlexError("E2012", "values expects 0 arguments", expr.span);
                return { kind: "Array", elementType: valueType };
              }
              default:
                throw new FlexError(
                  "E2024",
                  `Method '${prop}' not found on type HashMap`,
                  expr.span,
                );
            }
          }
          // Combinadores de Result/Option e diagnóstico de método inexistente em
          // enum (RFC-049). O checker é a primeira linha de defesa: um método
          // desconhecido nunca pode escapar como `Any` para o codegen, e o
          // `unwrap()` removido precisa de uma sugestão explícita.
          if (callerType.kind === "Enum") {
            return this.checkEnumMethodCall(callerType, caller.property, expr, env);
          }
          if (callerType.kind === "Struct" && callerType.name === "Channel") {
            if (caller.property === "send") {
              if (expr.args.length !== 1)
                throw new FlexError(
                  "E2025",
                  "Channel.send expects exactly 1 argument",
                  expr.span,
                );
              const argExpr = expr.args[0];
              this.checkExpr(argExpr, env);

              if (argExpr.kind === "Identifier") {
                const vInfo = env.get(argExpr.symbol);
                if (vInfo && vInfo.isMut) {
                  env.markMoved(argExpr.symbol);
                }
              }
              return { kind: "Void" };
            } else if (caller.property === "recv") {
              if (expr.args.length !== 0)
                throw new FlexError(
                  "E2025",
                  "Channel.recv expects exactly 0 arguments",
                  expr.span,
                );
              return callerType.genericArgs.length > 0 ? callerType.genericArgs[0] : { kind: "Any" };
            }
          }
          // Método de instância de um tipo nativo: `server.get(...)`, `consumer.listen(...)`, etc.
          if (callerType.kind === "Struct") {
            if (callerType.name === "Server") {
              if (caller.property === "route") {
                throw new FlexError(
                  "E2024",
                  "`server.route` foi removido na v0.2.0 — use `server.get`, `server.post`, `server.put`, `server.patch` ou `server.delete`",
                  expr.span,
                  "veja RFC-011 — o roteamento agora considera o verbo HTTP",
                );
              }
              if (["get", "post", "put", "patch", "delete"].includes(caller.property) && expr.args[1]?.kind === "LambdaExpr") {
                const lambda = expr.args[1];
                if (lambda.parameters.length > 0) {
                  (lambda.parameters[0] as any).__inferredType = { kind: "Struct", name: "Request", genericArgs: [] };
                }
                if (lambda.parameters.length > 1) {
                  (lambda.parameters[1] as any).__inferredType = { kind: "Struct", name: "Response", genericArgs: [] };
                }
              }
            }
            if (callerType.name === "Consumer" && caller.property === "listen" && expr.args[0]?.kind === "LambdaExpr") {
              const lambda = expr.args[0];
              if (lambda.parameters.length > 0) {
                (lambda.parameters[0] as any).__inferredType = { kind: "Struct", name: "EventMessage", genericArgs: [] };
              }
            }
            const methodSig = this.nativeTypes
              .get(callerType.name)
              ?.methods?.find((m) => m.name === caller.property);
            if (methodSig) {
              return this.checkNativeCall(
                `${callerType.name}.${methodSig.name}`,
                methodSig,
                expr.args,
                env,
                expr.span,
              );
            }
          }
        }

        // Método chamado sobre um objeto-trait: a assinatura vem do trait, com os
        // genéricos do `dyn Repository<Account>` substituídos (RFC-048 §3.2).
        // Sem isto o retorno sai como `Any` e o chamador perde a checagem.
        if (expr.caller.kind === "MemberExpr") {
          const recv = this.checkExpr(expr.caller.object, env);
          if (recv.kind === "Dyn") {
            const trait = this.traits.get(recv.traitName);
            const method = trait?.methods.find((m) => m.name === expr.caller.property);
            if (!trait || !method) {
              throw new FlexError(
                "E2047",
                `Trait '${recv.traitName}' has no method '${expr.caller.property}'`,
                expr.caller.span ?? expr.span,
              );
            }
            const subst = new Map<string, FlexType>();
            (trait.typeParameters ?? []).forEach((tp, i) => {
              subst.set(tp.name, recv.genericArgs[i] ?? ({ kind: "Any" } as FlexType));
            });
            for (const arg of expr.args) this.checkExpr(arg, env);
            return method.returnType
              ? this.resolveTypeNode(method.returnType, subst)
              : { kind: "Void" };
          }
        }

        // Garante que os argumentos da chamada sejam avaliados e gravados no typeMap
        for (const arg of expr.args) {
          this.checkExpr(arg, env);
        }

        return { kind: "Any" };
      }

      case "AssignmentExpr": {
        const assignValueType = this.checkExpr(expr.value, env);
        let assigneeType: FlexType = { kind: "Any" };

        if (expr.assignee.kind === "Identifier") {
          const varData = env.get(expr.assignee.symbol);
          if (varData?.isConst) {
            throw new FlexError(
              "E3003",
              `Cannot assign to constant '${expr.assignee.symbol}'`,
              expr.span,
              "Constantes são estritamente imutáveis.",
            );
          }
          if (varData && !varData.isMut) {
            throw new FlexError(
              "E3001",
              `Cannot assign twice to immutable variable '${expr.assignee.symbol}'`,
              expr.span,
            );
          }
          assigneeType = this.checkExpr(expr.assignee, env);
        } else if (expr.assignee.kind === "IndexExpr" || expr.assignee.kind === "MemberExpr") {
          let root: Expr = expr.assignee;
          while (root.kind === "MemberExpr" || root.kind === "IndexExpr") {
            root = root.object as any;
          }
          if (root.kind === "Identifier") {
            const rootData = env.get(root.symbol);
            if (rootData && !rootData.isMut) {
              throw new FlexError(
                "E3001",
                `Cannot mutate property of immutable variable '${root.symbol}'`,
                expr.span,
              );
            }
          }
          assigneeType = this.checkExpr(expr.assignee, env);
        }

        if (!this.isTypeAssignable(assigneeType, assignValueType)) {
          throw new FlexError(
            "E2001",
            `Cannot assign ${this.typeToString(assignValueType)} to ${this.typeToString(assigneeType)}`,
            expr.span,
          );
        }
        return assignValueType;
      }

      case "TryExpr": {
        // `expected` repassado como está: para quem consome (`req.json()`), o
        // tipo esperado da expressão INTEIRA (o valor já desembrulhado pelo `?`)
        // é o mesmo tipo esperado da chamada por trás do `?`.
        const tryType = this.checkExpr(expr.expression, env, expected);
        if (tryType.kind === "Any") return { kind: "Any" };

        // Checagem estrutural: `?` é uma operação sobre os tipos embutidos, não
        // sobre "qualquer enum cuja primeira variante se chame Ok".
        if (tryType.kind !== "Enum" || !isBuiltinType(tryType.name)) {
          throw new FlexError(
            "E2005",
            `? operator can only be applied to Result or Option, got ${this.typeToString(tryType)}`,
            expr.span,
          );
        }

        const currentReturn = env.get("__RETURN_TYPE__");
        if (currentReturn && currentReturn.type.kind !== "Any") {
          if (currentReturn.type.kind !== "Enum") {
            throw new FlexError(
              "E2007",
              `Cannot use ? operator in a function that returns ${this.typeToString(currentReturn.type)}`,
              expr.span,
            );
          }
          // O erro é propagado como está, então só cabe no retorno se for o mesmo tipo.
          if (currentReturn.type.name !== tryType.name) {
            throw new FlexError(
              "E2007",
              `Cannot use ? on ${tryType.name} in a function that returns ${this.typeToString(currentReturn.type)}`,
              expr.span,
            );
          }
          this.checkPropagatedPayload(tryType, currentReturn.type, expr.span);
        }

        const tryDecl = this.enums.get(tryType.name)!;
        const okVariant = successVariant(tryDecl);
        if (okVariant && okVariant.payload && okVariant.payload.length > 0) {
          return this.resolveTypeNode(
            okVariant.payload[0],
            this.genericSubst(tryDecl, tryType.genericArgs),
          );
        }
        return { kind: "Any" };
      }

      case "CatchExpr": {
        const tryType = this.checkExpr(expr.expression, env);
        if (tryType.kind === "Any") return { kind: "Any" };

        if (
          tryType.kind !== "Enum" ||
          tryType.name !== "Result" ||
          !tryType.genericArgs ||
          tryType.genericArgs.length < 2
        ) {
          throw new FlexError(
            "E2035",
            `'catch' operator can only be applied to 'Result<T, E>', got ${this.typeToString(tryType)}`,
            expr.expression.span ?? expr.span,
          );
        }

        const okType = tryType.genericArgs[0];
        const errType = tryType.genericArgs[1];

        const catchEnv = new TypeEnvironment(env);
        catchEnv.define(expr.errorBinder, errType, false);

        for (let i = 0; i < expr.body.body.length; i++) {
          const stmt = expr.body.body[i];
          if (i === expr.body.body.length - 1 && stmt.kind === "ExpressionStatement") {
            const bodyType = this.checkExpr(stmt.expression, catchEnv);
            if (!this.isTypeAssignable(okType, bodyType)) {
              throw new FlexError(
                "E2036",
                `'catch' block must return a value of type '${this.typeToString(okType)}', got '${this.typeToString(bodyType)}'`,
                stmt.expression.span ?? expr.span,
              );
            }
          } else {
            this.checkStmt(stmt, catchEnv);
          }
        }

        return okType;
      }

      case "LambdaExpr": {
        this.lambdaReturnStack.push(undefined);
        const lambdaEnv = new TypeEnvironment(env);
        for (const param of expr.parameters) {
          const pType =
            param.typeAnnotation && (param.typeAnnotation as any).name !== "Any"
              ? this.resolveTypeNode(param.typeAnnotation)
              : (param as any).__inferredType ?? { kind: "Any" };
          lambdaEnv.define(param.name, pType, !!param.isMut);
        }
        this.checkStmt(expr.body, lambdaEnv);
        const inferred = this.lambdaReturnStack.pop();
        const resType = inferred ?? { kind: "Void" };
        this.typeMap.set(expr, resType);
        return resType;
      }

      case "RangeExpr": {
        const startType = this.checkExpr(expr.start, env);
        const endType = this.checkExpr(expr.end, env);
        if (
          (startType.kind !== "Int" && startType.kind !== "Any") ||
          (endType.kind !== "Int" && endType.kind !== "Any")
        ) {
          throw new FlexError(
            "E2018",
            "For loop bounds must be Int",
            expr.span,
          );
        }
        return { kind: "Array", elementType: { kind: "Int" } };
      }

      case "MatchExpr": {
        // RFC-050 §3.3: `match` como expressão. O tipo do match é o tipo
        // uniforme produzido pelos braços.
        const matchType = this.checkMatch(expr, env, true);
        if (!matchType) {
          throw new FlexError(
            "E2034",
            "match as expression requires at least one arm",
            expr.span,
          );
        }
        return matchType;
      }

      default:
        return { kind: "Any" };
    }
  }

  // =========== UTILITÁRIOS ===========

  /**
   * @param subst substituição de parâmetros de tipo (ex: {T: Int, E: String} ao
   *              resolver o payload de uma variante de `Result<Int, String>`)
   */

  // ===================== Generics de usuário (RFC-047) =====================

  /** Procura `name` na pilha de parâmetros de tipo em escopo. */
  private lookupTypeParam(name: string): FlexType | undefined {
    for (let i = this.typeParamScope.length - 1; i >= 0; i--) {
      const bounds = this.typeParamScope[i]!.get(name);
      if (bounds) return { kind: "TypeParam", name, bounds };
    }
    return undefined;
  }

  private pushTypeParams(params: TypeParameter[] | undefined): void {
    const scope = new Map<string, string[]>();
    for (const p of params ?? []) {
      if (this.traits.size > 0 || true) {
        for (const bound of p.bounds) {
          if (!this.traits.has(bound)) {
            throw new FlexError(
              "E2040",
              `Trait '${bound}' used as a bound on '${p.name}' does not exist`,
              p.span,
            );
          }
        }
      }
      scope.set(p.name, p.bounds);
    }
    this.typeParamScope.push(scope);
  }

  private popTypeParams(): void {
    this.typeParamScope.pop();
  }

  /** Nomes dos parâmetros de tipo de uma declaração, venham de onde vierem. */
  private declTypeParamNames(decl: { typeParameters?: TypeParameter[]; typeParams?: string[] }): string[] {
    if (decl.typeParameters && decl.typeParameters.length > 0) return decl.typeParameters.map((p) => p.name);
    return decl.typeParams ?? [];
  }

  /**
   * Resolve um método chamado sobre um enum (RFC-049).
   *
   * Result/Option têm os combinadores funcionais declarados aqui, com a
   * assinatura da RFC. Enums de usuário não têm métodos hoje: qualquer chamada
   * é erro com span — nunca `Any`, que faria o defeito chegar ao codegen como
   * "erro interno do compilador".
   */
  private checkEnumMethodCall(
    receiver: { kind: "Enum"; name: string; genericArgs: FlexType[] },
    property: string,
    expr: Extract<Expr, { kind: "CallExpr" }>,
    env: TypeEnvironment,
  ): FlexType {
    const span = expr.caller.kind === "MemberExpr" ? expr.caller.span ?? expr.span : expr.span;
    const arity = (expected: number): void => {
      if (expr.args.length !== expected) {
        throw new FlexError(
          "E2012",
          `${receiver.name}.${property} expects ${expected} argument${expected === 1 ? "" : "s"}, got ${expr.args.length}`,
          span,
        );
      }
    };
    const payloadType = receiver.genericArgs[0] ?? ({ kind: "Any" } as FlexType);

    if (property === "unwrap") {
      throw new FlexError(
        "E2048",
        `Method 'unwrap' does not exist on ${this.typeToString(receiver)}`,
        span,
        "use `expect(msg)` to abort with a message, or `unwrap_or(v)` / `unwrap_or_else(f)` for a default value",
      );
    }

    if (receiver.name === "Option") {
      switch (property) {
        case "is_some":
        case "is_none": {
          arity(0);
          return { kind: "Bool" };
        }
        case "map": {
          arity(1);
          const transformed = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          return {
            kind: "Enum",
            name: "Option",
            genericArgs: [transformed ?? ({ kind: "Any" } as FlexType)],
          };
        }
        case "and_then": {
          arity(1);
          const chained = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          let nextType: FlexType = { kind: "Any" };
          if (chained.kind === "Enum") {
            if (chained.name !== "Option") {
              throw new FlexError(
                "E2009",
                `Option.and_then callback must return Option<U>, got ${this.typeToString(chained)}`,
                expr.args[0]!.span ?? span,
              );
            }
            nextType = chained.genericArgs[0] ?? ({ kind: "Any" } as FlexType);
          }
          return { kind: "Enum", name: "Option", genericArgs: [nextType] };
        }
        case "filter": {
          arity(1);
          const predicate = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          if (predicate.kind !== "Any" && predicate.kind !== "Bool") {
            throw new FlexError(
              "E2009",
              `Option.filter callback must return Bool, got ${this.typeToString(predicate)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return receiver;
        }
        case "unwrap_or": {
          arity(1);
          const fallback = this.checkExpr(expr.args[0]!, env, payloadType);
          if (!this.isTypeAssignable(payloadType, fallback)) {
            throw new FlexError(
              "E2009",
              `Option.unwrap_or expects ${this.typeToString(payloadType)}, got ${this.typeToString(fallback)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
        case "unwrap_or_else": {
          arity(1);
          const fallback = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          if (fallback.kind !== "Any" && !this.isTypeAssignable(payloadType, fallback)) {
            throw new FlexError(
              "E2009",
              `Option.unwrap_or_else callback must return ${this.typeToString(payloadType)}, got ${this.typeToString(fallback)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
        case "ok_or": {
          arity(1);
          const errorType = this.checkExpr(expr.args[0]!, env);
          return { kind: "Enum", name: "Result", genericArgs: [payloadType, errorType] };
        }
        case "expect": {
          arity(1);
          const message = this.checkExpr(expr.args[0]!, env);
          if (!this.isTypeAssignable({ kind: "String" }, message)) {
            throw new FlexError(
              "E2009",
              `Option.expect expects a String message, got ${this.typeToString(message)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
      }
      throw this.unknownEnumMethod(receiver, property, span);
    }

    if (receiver.name === "Result") {
      const errorType = receiver.genericArgs[1] ?? ({ kind: "Any" } as FlexType);
      switch (property) {
        case "is_ok":
        case "is_err": {
          arity(0);
          return { kind: "Bool" };
        }
        case "map": {
          arity(1);
          const transformed = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          return {
            kind: "Enum",
            name: "Result",
            genericArgs: [transformed ?? ({ kind: "Any" } as FlexType), errorType],
          };
        }
        case "map_err": {
          arity(1);
          const translated = this.checkHigherOrderArg(expr.args[0]!, errorType, env);
          return {
            kind: "Enum",
            name: "Result",
            genericArgs: [payloadType, translated ?? ({ kind: "Any" } as FlexType)],
          };
        }
        case "and_then": {
          arity(1);
          const chained = this.checkHigherOrderArg(expr.args[0]!, payloadType, env);
          let nextType: FlexType = { kind: "Any" };
          if (chained.kind === "Enum") {
            if (chained.name !== "Result") {
              throw new FlexError(
                "E2009",
                `Result.and_then callback must return Result<U, E>, got ${this.typeToString(chained)}`,
                expr.args[0]!.span ?? span,
              );
            }
            const chainedError = chained.genericArgs[1] ?? ({ kind: "Any" } as FlexType);
            if (
              errorType.kind !== "Any" &&
              chainedError.kind !== "Any" &&
              !this.isTypeAssignable(errorType, chainedError)
            ) {
              throw new FlexError(
                "E2009",
                `Result.and_then callback must keep error type ${this.typeToString(errorType)}, got ${this.typeToString(chainedError)}`,
                expr.args[0]!.span ?? span,
              );
            }
            nextType = chained.genericArgs[0] ?? ({ kind: "Any" } as FlexType);
          }
          return { kind: "Enum", name: "Result", genericArgs: [nextType, errorType] };
        }
        case "unwrap_or": {
          arity(1);
          const fallback = this.checkExpr(expr.args[0]!, env, payloadType);
          if (!this.isTypeAssignable(payloadType, fallback)) {
            throw new FlexError(
              "E2009",
              `Result.unwrap_or expects ${this.typeToString(payloadType)}, got ${this.typeToString(fallback)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
        case "unwrap_or_else": {
          arity(1);
          const fallback = this.checkHigherOrderArg(expr.args[0]!, errorType, env);
          if (fallback.kind !== "Any" && !this.isTypeAssignable(payloadType, fallback)) {
            throw new FlexError(
              "E2009",
              `Result.unwrap_or_else callback must return ${this.typeToString(payloadType)}, got ${this.typeToString(fallback)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
        case "ok": {
          arity(0);
          return { kind: "Enum", name: "Option", genericArgs: [payloadType] };
        }
        case "expect": {
          arity(1);
          const message = this.checkExpr(expr.args[0]!, env);
          if (!this.isTypeAssignable({ kind: "String" }, message)) {
            throw new FlexError(
              "E2009",
              `Result.expect expects a String message, got ${this.typeToString(message)}`,
              expr.args[0]!.span ?? span,
            );
          }
          return payloadType;
        }
      }
      throw this.unknownEnumMethod(receiver, property, span);
    }

    throw this.unknownEnumMethod(receiver, property, span);
  }

  /** Sugestão por proximidade e erro acionável para método inexistente em enum. */
  private unknownEnumMethod(
    receiver: { kind: "Enum"; name: string; genericArgs: FlexType[] },
    property: string,
    span?: Span,
  ): FlexError {
    const candidates =
      receiver.name === "Option"
        ? ["is_some", "is_none", "map", "and_then", "filter", "unwrap_or", "unwrap_or_else", "ok_or", "expect"]
        : receiver.name === "Result"
          ? ["is_ok", "is_err", "map", "map_err", "and_then", "unwrap_or", "unwrap_or_else", "ok", "expect"]
          : [];
    const suggestion = this.closestName(property, candidates);
    return new FlexError(
      "E2048",
      `Method '${property}' not found on ${this.typeToString(receiver)}`,
      span,
      suggestion ? `did you mean '${suggestion}'?` : undefined,
    );
  }

  /** Menor distância de edição; só sugere quando o erro está perto do nome real. */
  private closestName(name: string, candidates: string[]): string | undefined {
    let best: string | undefined;
    let bestDistance = Infinity;
    for (const candidate of candidates) {
      const distance = this.editDistance(name, candidate);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }
    const threshold = Math.max(1, Math.floor(name.length / 3));
    return best !== undefined && bestDistance <= threshold ? best : undefined;
  }

  private editDistance(a: string, b: string): number {
    const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let diagonal = previous[0]!;
      previous[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const above = previous[j]!;
        previous[j] = Math.min(
          previous[j]! + 1,
          previous[j - 1]! + 1,
          diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
        diagonal = above;
      }
    }
    return previous[b.length]!;
  }

  /** Mapa de substituição de uma struct genérica instanciada: `Box<Int>` → {T: Int}. */
  private structSubst(decl: StructDeclaration, genericArgs: FlexType[]): Map<string, FlexType> {
    const subst = new Map<string, FlexType>();
    for (const [i, name] of this.declTypeParamNames(decl).entries()) {
      subst.set(name, genericArgs[i] ?? { kind: "Any" });
    }
    return subst;
  }

  /**
   * Verifica os bounds de uma instanciação: `Page<Account>` sob `<T: Comparable>`
   * exige `impl Comparable for Account` registrado (RFC-047 §5).
   */
  private checkBounds(
    params: TypeParameter[] | undefined,
    args: FlexType[],
    where: string,
    span?: Span,
  ): void {
    for (const [i, param] of (params ?? []).entries()) {
      const arg = args[i];
      if (!arg || param.bounds.length === 0) continue;
      // TypeParam repassado adiante: o bound é cobrado onde ele for instanciado.
      if (arg.kind === "TypeParam") continue;
      if (arg.kind === "Any") continue;

      for (const bound of param.bounds) {
        if (!this.typeImplementsTrait(arg, bound)) {
          throw new FlexError(
            "E2041",
            `${this.typeToString(arg)} does not implement '${bound}', required by ${where}`,
            span,
          );
        }
      }
    }
  }

  /**
   * Unificação estrutural para inferir parâmetros de tipo no site de chamada:
   * casa a anotação declarada (`[T]`, `Box<T>`, `T`) com o tipo concreto do
   * argumento, preenchendo `subst`. Primeira ocorrência vence — a checagem de
   * compatibilidade depois cobra as demais (RFC-047 §3.3).
   */
  private unifyTypeParams(
    declared: TypeNode,
    actual: FlexType,
    params: TypeParameter[],
    subst: Map<string, FlexType>,
  ): void {
    const names = params.map((p) => p.name);

    if (declared.kind === "NamedTypeNode") {
      if (names.includes(declared.name) && !subst.has(declared.name)) {
        subst.set(declared.name, actual);
      }
      return;
    }
    if (declared.kind === "ArrayTypeNode" && actual.kind === "Array") {
      this.unifyTypeParams(declared.elementType, actual.elementType, params, subst);
      return;
    }
    if (declared.kind === "GenericTypeNode") {
      const args =
        actual.kind === "Struct" || actual.kind === "Enum" ? actual.genericArgs : [];
      declared.typeArguments.forEach((argNode, i) => {
        const concrete = args[i];
        if (concrete) this.unifyTypeParams(argNode, concrete, params, subst);
      });
    }
  }

  /**
   * Segurança de objeto (RFC-048 §3.4): um trait só pode virar `dyn` se nenhum
   * método tiver parâmetro de tipo próprio (o Go não aceita — RFC-047 §7) nem
   * receber/devolver `Self` por valor (o tamanho é desconhecido atrás da
   * indireção). Traits que violam seguem utilizáveis como bound genérico.
   */
  private assertObjectSafe(traitName: string, span?: Span): void {
    const trait = this.traits.get(traitName);
    if (!trait) return;

    for (const method of trait.methods) {
      const offender = method.parameters.find(
        (p) => p.typeAnnotation.kind === "NamedTypeNode" && p.typeAnnotation.name === "Self",
      );
      const returnsSelf =
        method.returnType?.kind === "NamedTypeNode" && method.returnType.name === "Self";

      if (offender || returnsSelf) {
        throw new FlexError(
          "E2045",
          `Trait '${traitName}' is not object safe: method '${method.name}' uses 'Self' by value, so it cannot be used as 'dyn ${traitName}'`,
          span,
          `use the generic form instead: <T: ${traitName}>`,
        );
      }
    }
  }

  private typeImplementsTrait(type: FlexType, traitName: string): boolean {
    const typeName =
      type.kind === "Struct" || type.kind === "Enum" ? type.name : this.typeToString(type);
    return this.traitImpls.get(typeName)?.has(traitName) ?? false;
  }

  private resolveTypeNode(node: TypeNode, subst?: Map<string, FlexType>): FlexType {
    switch (node.kind) {
      case "NamedTypeNode":
        const bound = subst?.get(node.name);
        if (bound) return bound;
        if (node.name === "Int") return { kind: "Int" };
        if (node.name === "Float") return { kind: "Float" };
        if (node.name === "String") return { kind: "String" };
        if (node.name === "Bool") return { kind: "Bool" };
        if (node.name === "HashMap" || node.name === "Map") {
          return { kind: "HashMap", keyType: { kind: "Any" }, valueType: { kind: "Any" } };
        }
        if (node.name === "Array") {
          return { kind: "Array", elementType: { kind: "Any" } };
        }
        const asParam = this.lookupTypeParam(node.name);
        if (asParam) return asParam;
        if (this.enums.has(node.name)) return { kind: "Enum", name: node.name, genericArgs: [] };
        // Nome de trait em posição de tipo, sem `dyn`: sem o marcador o leitor
        // não distingue despacho estático de dinâmico, então a linguagem exige
        // a escolha explícita (RFC-048 §3.1).
        if (this.traits.has(node.name)) {
          throw new FlexError(
            "E2046",
            `'${node.name}' is a trait and cannot be used directly as a type`,
            node.span,
            `use 'dyn ${node.name}' for dynamic dispatch, or '<T: ${node.name}>' for static dispatch`,
          );
        }
        return { kind: "Struct", name: node.name, genericArgs: [] };

      case "DynTypeNode": {
        if (!this.traits.has(node.traitName)) {
          throw new FlexError(
            "E2044",
            `'${node.traitName}' is not a trait — 'dyn' requires a trait`,
            node.span,
          );
        }
        this.assertObjectSafe(node.traitName, node.span);
        return {
          kind: "Dyn",
          traitName: node.traitName,
          genericArgs: node.typeArguments.map((t) => this.resolveTypeNode(t, subst)),
        };
      }

      case "ArrayTypeNode":
        return { kind: "Array", elementType: this.resolveTypeNode(node.elementType, subst) };

      case "GenericTypeNode":
        const genericArgs = node.typeArguments.map((t) => this.resolveTypeNode(t, subst));
        if (node.name === "HashMap" || node.name === "Map") {
          return {
            kind: "HashMap",
            keyType: genericArgs[0] ?? { kind: "Any" },
            valueType: genericArgs[1] ?? { kind: "Any" },
          };
        }
        if (node.name === "Array") {
          return { kind: "Array", elementType: genericArgs[0] ?? { kind: "Any" } };
        }
        if (this.enums.has(node.name)) {
          return { kind: "Enum", name: node.name, genericArgs };
        }
        return { kind: "Struct", name: node.name, genericArgs };
    }
  }

  /**
   * Liga os parâmetros de tipo de um enum aos argumentos concretos daquela
   * instanciação. O que não foi informado vira `Any`, para não inventar tipo.
   */
  /**
   * Chamada a um método de módulo nativo. A validação é por aridade: os tipos
   * dos argumentos de métodos nativos continuam sem checagem, como antes desta
   * RFC — limitação conhecida, não regressão.
   */
  private checkNativeCall(
    label: string,
    signature: NativeSignature,
    args: Expr[],
    env: TypeEnvironment,
    callSpan?: Span,
  ): FlexType {
    const min = signature.minArity ?? signature.arity ?? 0;
    const max = signature.maxArity ?? signature.arity ?? min;
    if (args.length < min || args.length > max) {
      const expected =
        min === max
          ? `exactly ${min} argument${min === 1 ? "" : "s"}`
          : `between ${min} and ${max} arguments`;
      throw new FlexError("E2008", `${label} expects ${expected}, got ${args.length}`, callSpan);
    }
    for (const arg of args) {
      this.checkExpr(arg, env);
    }
    return signature.returns;
  }

  /**
   * O `?` devolve o payload de sucesso e propaga qualquer outra variante **como
   * está** — logo os parâmetros de tipo que essas variantes carregam (o `E` de
   * `Result<T, E>`) precisam caber no retorno da função. `Option.None` não carrega
   * nada, então propagar `Option<User>` de uma função `-> Option<String>` é seguro.
   */
  private checkHigherOrderArg(arg: Expr, elemType: FlexType, env: TypeEnvironment): FlexType {
    if (arg.kind === "LambdaExpr" && arg.parameters.length > 0) {
      (arg.parameters[0] as any).__inferredType = elemType;
    }
    return this.checkExpr(arg, env);
  }

  private checkPropagatedPayload(tryType: FlexType, returnType: FlexType, span?: Span): void {
    if (tryType.kind !== "Enum" || returnType.kind !== "Enum") return;
    const decl = this.enums.get(tryType.name);
    if (!decl) return;

    const success = successVariant(decl);
    const params = decl.typeParams ?? [];

    for (const variant of decl.variants) {
      if (variant === success) continue;
      for (const payload of variant.payload ?? []) {
        if (payload.kind !== "NamedTypeNode") continue;
        const position = params.indexOf(payload.name);
        if (position < 0) continue;

        const propagated = tryType.genericArgs[position];
        const expected = returnType.genericArgs[position];
        if (!propagated || !expected) continue;
        if (!this.isTypeAssignable(expected, propagated)) {
          throw new FlexError(
            "E2007",
            `? propagates ${this.typeToString(tryType)}, which does not fit the return type ${this.typeToString(returnType)}`,
            span,
          );
        }
      }
    }
  }

  /**
   * Inferência na construção de uma variante: `Result.Ok(5)` diz que T é Int,
   * mas não diz nada sobre E — o que não dá para inferir fica `Any`.
   */
  private inferGenericArgs(
    decl: EnumDeclaration,
    payloadTypes: TypeNode[],
    argTypes: FlexType[],
  ): FlexType[] {
    return (decl.typeParams ?? []).map((param) => {
      const position = payloadTypes.findIndex(
        (node) => node.kind === "NamedTypeNode" && node.name === param,
      );
      const inferred = position >= 0 ? argTypes[position] : undefined;
      return inferred ?? { kind: "Any" };
    });
  }

  private genericSubst(decl: EnumDeclaration, genericArgs: FlexType[]): Map<string, FlexType> {
    const subst = new Map<string, FlexType>();
    for (const [i, param] of (decl.typeParams ?? []).entries()) {
      subst.set(param, genericArgs[i] ?? { kind: "Any" });
    }
    return subst;
  }

  private isTypeAssignable(target: FlexType, source: FlexType): boolean {
    if (target.kind === "Any" || source.kind === "Any") return true;
    // Coerção implícita para objeto-trait: uma struct é aceita onde `dyn Trait`
    // é esperado se e somente se houver `impl Trait for Struct` (RFC-048 §3.3).
    if (target.kind === "Dyn") {
      if (source.kind === "Dyn") return source.traitName === target.traitName;
      return this.typeImplementsTrait(source, target.traitName);
    }
    // A direção inversa perderia informação e exigiria downcast — recusada.
    if (source.kind === "Dyn") return false;

    // Dentro de uma declaração genérica, T só é compatível com o mesmo T. Isso é
    // o que dá sentido ao bound: sem ele, T não suporta operação nenhuma (§3.2).
    if (target.kind === "TypeParam" || source.kind === "TypeParam") {
      return (
        target.kind === "TypeParam" &&
        source.kind === "TypeParam" &&
        target.name === source.name
      );
    }
    if (target.kind === "HashMap" || source.kind === "HashMap") {
      if (target.kind === "HashMap" && source.kind === "HashMap") {
        return (
          this.isTypeAssignable(target.keyType, source.keyType) &&
          this.isTypeAssignable(target.valueType, source.valueType)
        );
      }
      if (target.kind === "HashMap" && source.kind === "Map") return true;
      if (target.kind === "Map" && source.kind === "HashMap") return true;
      return false;
    }
    if (target.kind !== source.kind) return false;

    if (target.kind === "Array" && source.kind === "Array") {
      return this.isTypeAssignable(target.elementType, source.elementType);
    }
    if (target.kind === "Struct" && source.kind === "Struct") {
      if (target.name !== source.name) return false;
      // Instanciações precisam ser compatíveis: Box<Int> não aceita Box<String>.
      const arity = Math.max(target.genericArgs.length, source.genericArgs.length);
      for (let i = 0; i < arity; i++) {
        const targetArg = target.genericArgs[i];
        const sourceArg = source.genericArgs[i];
        if (!targetArg || !sourceArg) continue;
        if (!this.isTypeAssignable(targetArg, sourceArg)) return false;
      }
      return true;
    }
    if (target.kind === "Enum" && source.kind === "Enum") {
      if (target.name !== source.name) return false;
      // Instanciações precisam ser compatíveis: Result<Int, String> não aceita
      // um Result<String, ...>. Argumento ausente ou Any casa com qualquer coisa.
      const arity = Math.max(target.genericArgs.length, source.genericArgs.length);
      for (let i = 0; i < arity; i++) {
        const targetArg = target.genericArgs[i];
        const sourceArg = source.genericArgs[i];
        if (!targetArg || !sourceArg) continue;
        if (!this.isTypeAssignable(targetArg, sourceArg)) return false;
      }
      return true;
    }
    return true;
  }

  private typeToString(type: FlexType): string {
    switch (type.kind) {
      case "Int": return "Int";
      case "Float": return "Float";
      case "String": return "String";
      case "Bool": return "Bool";
      case "Any": return "Any";
      case "TypeParam": return type.name;
      case "Dyn":
        return type.genericArgs.length > 0
          ? `dyn ${type.traitName}<${type.genericArgs.map((t) => this.typeToString(t)).join(", ")}>`
          : `dyn ${type.traitName}`;
      case "Void": return "Void";
      case "Map": return "Map";
      case "HashMap":
        return `HashMap<${this.typeToString(type.keyType)}, ${this.typeToString(type.valueType)}>`;
      case "Array": return `[${this.typeToString(type.elementType)}]`;
      case "Struct":
        if (type.genericArgs.length > 0) {
           return `${type.name}<${type.genericArgs.map(t => this.typeToString(t)).join(", ")}>`;
        }
        return type.name;
      case "Enum":
        if (type.genericArgs.length > 0) {
           return `${type.name}<${type.genericArgs.map(t => this.typeToString(t)).join(", ")}>`;
        }
        return type.name;
    }
  }
}
