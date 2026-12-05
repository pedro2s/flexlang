export enum TokenType {
  Number = "NUMBER",
  String = "STRING",
  Let = "LET",
  Const = "CONST",
  Mut = "MUT",
  Enum = "ENUM",
  Match = "MATCH",
  Scope = "SCOPE",
  Spawn = "SPAWN",
  Trait = "TRAIT",
  Dyn = "DYN",
  Import = "IMPORT",
  From = "FROM",
  Print = "PRINT",
  If = "IF", // Novos tokens para controle de fluxo
  Else = "ELSE",
  For = "FOR", // Novos tokens de laços
  In = "IN", // Palavra-chave para laços
  Identifier = "ID",
  Assign = "ASSIGN",
  Plus = "PLUS",
  EqEq = "EQEQ", // Operadores de comparação (==, >, <)
  Gt = "GT",
  Lt = "LT",
  DotDot = "DOTDOT", // Operador de range (..)
  Colon = "COLON",
  FatArrow = "FAT_ARROW", // =>
  Question = "QUESTION", // ?
  Semi = "SEMI",
  LParen = "LPAREN",
  RParen = "RPAREN",
  LBrace = "LBRACE", // Chaves { }
  RBrace = "RBRACE",
  EOF = "EOF",
  Func = "FUNC",
  Return = "RETURN",
  Comma = "COMMA", // Vírgula
  Arrow = "ARROW", // ->
  Struct = "STRUCT", // struct
  Dot = "DOT", // .
  Impl = "IMPL",
  Self = "SELF",
  Minus = "MINUS", // -
  Star = "STAR", // *
  Slash = "SLASH", // /
  NotEq = "NOTEQ", // !=
  LtEq = "LTEQ", // <=
  GtEq = "GTEQ", // >=
  And = "AND", // &&
  Or = "OR", // ||
  Bang = "BANG", // !
  Modulo = "MODULO", // %
  While = "WHILE",
  LBracket = "LBRACKET", // [
  RBracket = "RBRACKET", // ]
  True = "TRUE", // true
  False = "FALSE", // false
  Pipe = "PIPE", // | (delimitador de parâmetros de lambda)
  Break = "BREAK", // break
  Continue = "CONTINUE", // continue
  Catch = "CATCH", // catch (RFC-029)
  Hash = "HASH", // # (RFC-041 attributes como #[test])
}

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  column: number;
}

export interface Span {
  file: string; // caminho absoluto — obrigatório em projeto multi-arquivo
  line: number; // 1-based
  column: number; // 1-based
  endLine: number;
  endColumn: number;
}

/**
 * Endereço de slot de uma variável lexicalmente resolvida (RFC-051 §4).
 *
 * `depth` — quantos ambientes subir a partir do ambiente corrente até o
 * ambiente que guarda o slot (0 = escopo atual);
 * `slot` — índice do valor dentro do array de slots daquele ambiente.
 */
export interface SlotRef {
  depth: number;
  slot: number;
}

// --- Definição da AST (Discriminated Unions) ---

export type Stmt =
  | VarDeclaration
  | ConstDeclaration
  | PrintStmt
  | IfStmt
  | ForStmt
  | WhileStmt
  | BlockStmt
  | FunctionDeclaration
  | ReturnStmt
  | StructDeclaration
  | ImplDeclaration
  | EnumDeclaration
  | MatchStmt
  | ScopeStmt
  | SpawnStmt
  | TraitDeclaration
  | ImportDeclaration
  | BreakStmt
  | ContinueStmt
  | ExpressionStatement;

export type Expr =
  | NumericLiteral
  | BooleanLiteral
  | StringLiteral
  | StringInterpolationExpr
  | Identifier
  | BinaryExpr
  | LogicalExpr
  | UnaryExpr
  | CallExpr
  | StructExpr
  | MemberExpr
  | ArrayLiteral
  | IndexExpr
  | TryExpr
  | AssignmentExpr
  | LambdaExpr
  | MapLiteral
  | RangeExpr
  | CatchExpr
  | MatchExpr;

export interface RangeExpr {
  kind: "RangeExpr";
  start: Expr;
  end: Expr;
  span?: Span;
}

export interface BooleanLiteral {
  kind: "BooleanLiteral";
  value: boolean;
  span?: Span;
}

export interface ExpressionStatement {
  kind: "ExpressionStatement";
  expression: Expr;
  span?: Span;
}

// --- Definição dos Nós de Tipagem ---

export type TypeNode =
  | NamedTypeNode
  | GenericTypeNode
  | ArrayTypeNode
  | DynTypeNode;

/**
 * Objeto-trait: `dyn Shape`, `dyn Repository<Account>` (RFC-048 §3.1).
 * O marcador `dyn` é obrigatório — sem ele `s: Shape` pareceria um tipo
 * concreto, escondendo do leitor que o despacho é resolvido em runtime.
 */
export interface DynTypeNode {
  kind: "DynTypeNode";
  traitName: string;
  typeArguments: TypeNode[];
  span?: Span;
}

/**
 * Parâmetro de tipo declarado por `struct Box<T>`, `func first<T>`, etc. (RFC-047).
 * `bounds` lista os traits que o argumento concreto precisa implementar
 * (`<T: Comparable + Serializable>`); vazio = irrestrito.
 */
export interface TypeParameter {
  name: string;
  bounds: string[];
  span?: Span;
}

export interface NamedTypeNode {
  kind: "NamedTypeNode";
  name: string; // ex: "Int", "String"
  span?: Span;
}

export interface GenericTypeNode {
  kind: "GenericTypeNode";
  name: string; // ex: "Result"
  typeArguments: TypeNode[]; // ex: [NamedTypeNode("Int")]
  span?: Span;
}

export interface ArrayTypeNode {
  kind: "ArrayTypeNode";
  elementType: TypeNode; // ex: [Int] (Array de Int)
  span?: Span;
}

// --- Fim Tipagem ---

export interface AssignmentExpr {
  kind: "AssignmentExpr";
  assignee: Identifier | MemberExpr | IndexExpr; // Target of the assignment (e.g., Identifier or MemberExpr)
  value: Expr;
  span?: Span;
}

export interface StringInterpolationExpr {
  kind: "StringInterpolationExpr";
  parts: (string | Expr)[];
  span?: Span;
}

export interface LogicalExpr {
  kind: "LogicalExpr";
  left: Expr;
  operator: string;
  right: Expr;
  span?: Span;
}

export interface UnaryExpr {
  kind: "UnaryExpr";
  operator: string;
  argument: Expr;
  span?: Span;
}

export interface WhileStmt {
  kind: "WhileStmt";
  condition: Expr;
  body: BlockStmt;
  span?: Span;
}

export interface ArrayLiteral {
  kind: "ArrayLiteral";
  elements: Expr[];
  span?: Span;
}

export interface IndexExpr {
  kind: "IndexExpr";
  object: Expr;
  index: Expr;
  span?: Span;
}

export interface TraitDeclaration {
  kind: "TraitDeclaration";
  name: string;
  typeParameters?: TypeParameter[];
  methods: {
    name: string;
    parameters: Parameter[];
    returnType?: TypeNode;
    span?: Span;
  }[];
  span?: Span;
}

export interface ImportDeclaration {
  kind: "ImportDeclaration";
  moduleName: string;
  imports: string[];
  span?: Span;
}

export interface ImplDeclaration {
  kind: "ImplDeclaration";
  structName: string;
  typeParameters?: TypeParameter[];
  /** Argumentos de tipo do alvo: `impl<T> Box<T>` → ["T"]. */
  targetTypeArgs?: TypeNode[];
  traitTypeArgs?: TypeNode[];
  traitName?: string; // Opcional: só preenchido se for `impl Trait for Struct`
  methods: FunctionDeclaration[];
  span?: Span;
}

export interface StructDeclaration {
  kind: "StructDeclaration";
  name: string;
  typeParameters?: TypeParameter[];
  properties: { name: string; typeAnnotation: TypeNode; span?: Span }[];
  span?: Span;
}

export interface StructExpr {
  kind: "StructExpr";
  structName: string;
  properties: { name: string; value: Expr; span?: Span }[];
  span?: Span;
}

export interface MemberExpr {
  kind: "MemberExpr";
  object: Expr; // A variável que guarda a struct (ex: p)
  property: string; // O nome da propriedade (ex: x)
  span?: Span;
}

export interface Parameter {
  name: string;
  typeAnnotation: TypeNode;
  isMut?: boolean;
  span?: Span;
  /** Endereço (depth, slot) da variável lexical (padrão/resolvido pelo Resolver). */
  resolvedSlot?: SlotRef;
}

export interface AttributeNode {
  kind: "Attribute";
  name: string;
  args?: Expr[];
  span?: Span;
}

export interface FunctionDeclaration {
  kind: "FunctionDeclaration";
  name: string;
  typeParameters?: TypeParameter[];
  parameters: Parameter[];
  returnType?: TypeNode | undefined;
  body: BlockStmt;
  attributes?: AttributeNode[];
  /**
   * Marcação de efeito da RFC-051 §3.2, preenchida pelo passe de análise
   * (`effect_analysis.ts`) depois do checker. `false` garante que a função é
   * puramente síncrona; ausente/`true` significa que pode suspender.
   */
  maySuspend?: boolean;
  span?: Span;
  /** Quantidade de slots (parâmetros + variáveis locais nomeadas) do escopo da função. */
  slotCount?: number;
}

export interface ReturnStmt {
  kind: "ReturnStmt";
  value?: Expr | undefined;
  span?: Span;
}

export interface CallExpr {
  kind: "CallExpr";
  caller: Expr; // Geralmente Identifier para funções
  args: Expr[];
  span?: Span;
}

export interface BlockStmt {
  kind: "BlockStmt";
  body: Stmt[];
  span?: Span;
  /** Quantidade de slots do escopo criado para este bloco. */
  slotCount?: number;
}

export interface IfStmt {
  kind: "IfStmt";
  condition: Expr;
  consequent: BlockStmt;
  alternate?: BlockStmt | IfStmt | undefined; // Suporta BlockStmt ou IfStmt recursivo para 'else if'
  span?: Span;
}

export interface BreakStmt {
  kind: "BreakStmt";
  span?: Span;
}

export interface ContinueStmt {
  kind: "ContinueStmt";
  span?: Span;
}

export interface ForStmt {
  kind: "ForStmt";
  iteratorName: string;
  indexName?: string | undefined;
  iterable: Expr;
  body: BlockStmt;
  span?: Span;
  /** Slots dos nomes de laço: [iteratorName, indexName?] (Resolver). */
  resolvedSlots?: SlotRef[];
}

export interface VarDeclaration {
  kind: "VarDeclaration";
  name: string;
  value: Expr;
  typeAnnotation?: TypeNode | undefined;
  isMut: boolean;
  span?: Span;
  /** Endereço (depth, slot) da variável (Resolver). */
  resolvedSlot?: SlotRef;
}

export interface ConstDeclaration {
  kind: "ConstDeclaration";
  name: string;
  value: Expr;
  typeAnnotation?: TypeNode | undefined;
  span?: Span;
  /** Endereço (depth, slot) da variável (Resolver). */
  resolvedSlot?: SlotRef;
}

export interface PrintStmt {
  kind: "PrintStmt";
  value: Expr;
  span?: Span;
}

export interface BinaryExpr {
  kind: "BinaryExpr";
  left: Expr;
  operator: string;
  right: Expr;
  span?: Span;
}

export interface NumericLiteral {
  kind: "NumericLiteral";
  value: number;
  isFloat?: boolean;
  span?: Span;
}

export interface StringLiteral {
  kind: "StringLiteral";
  value: string;
  span?: Span;
}

export interface Identifier {
  kind: "Identifier";
  symbol: string;
  span?: Span;
  /** Endereço (depth, slot) da variável resolvida pelo Resolver. */
  resolvedSlot?: SlotRef;
}

// --- Enum e Pattern Matching ---

export interface EnumVariantDecl {
  name: string;
  payload?: TypeNode[];
  span?: Span;
}

export interface EnumDeclaration {
  kind: "EnumDeclaration";
  name: string;
  typeParameters?: TypeParameter[];
  variants: EnumVariantDecl[];
  /**
   * Parâmetros de tipo do enum (ex: ["T", "E"] em `Result<T, E>`).
   * Só os enums embutidos têm — o parser não aceita generics de usuário.
   */
  typeParams?: string[];
  span?: Span;
}

export interface MatchArm {
  /**
   * Discrimina o tipo de padrão (RFC-050 §3.1):
   * - "variant": padrão `Enum.Variant(binders...)`
   * - "wildcard": padrão `_`
   */
  pattern: "variant" | "wildcard";
  enumName?: string; // Só para padrão "variant"
  variantName?: string; // Só para padrão "variant"
  binders: string[]; // Variáveis para mapear o payload (ex: v em Ok(v))
  body: BlockStmt;
  /** Slots dos binders: um SlotRef por binder (Resolver). */
  resolvedSlots?: SlotRef[];
  /**
   * Guard `if <cond>` (RFC-050 §3.2). É avaliado após o binding do padrão
   * casar e tem os binders disponíveis.
   */
  guard?: Expr;
  span?: Span;
}

export interface MatchStmt {
  kind: "MatchStmt";
  value: Expr;
  arms: MatchArm[];
  span?: Span;
}

/**
 * `match` usado como expressão (RFC-050 §3.3): o valor do match é o valor
 * de cada braço — a última expressão do bloco de cada braço.
 */
export interface MatchExpr {
  kind: "MatchExpr";
  value: Expr;
  arms: MatchArm[];
  span?: Span;
}

export interface ScopeStmt {
  kind: "ScopeStmt";
  deadline?: Expr; // Opcional, para timeout
  body: BlockStmt;
  span?: Span;
}

export interface SpawnStmt {
  kind: "SpawnStmt";
  body: BlockStmt;
  span?: Span;
}

export interface TryExpr {
  kind: "TryExpr";
  expression: Expr;
  span?: Span;
}

export interface LambdaExpr {
  kind: "LambdaExpr";
  parameters: Parameter[];
  body: BlockStmt;
  /**
   * Marcação de efeito da RFC-051 §3.2. Uma lambda é uma função anônima: quando
   * é passada como valor, o alvo da chamada deixa de ser resolvível
   * estaticamente e a análise é conservadora — mas o corpo dela ainda pode
   * rodar no caminho síncrono quando não suspende.
   */
  maySuspend?: boolean;
  span?: Span;
}

export interface MapLiteral {
  kind: "MapLiteral";
  properties: { key: string; value: Expr; span?: Span }[];
  span?: Span;
}

export interface CatchExpr {
  kind: "CatchExpr";
  expression: Expr;
  errorBinder: string;
  body: BlockStmt;
  span?: Span;
  /** Endereço (depth, slot) do binder do catch (Resolver). */
  resolvedSlot?: SlotRef;
}
