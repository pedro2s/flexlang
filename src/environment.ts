/**
 * Environment baseado em array (RFC-051 §4).
 *
 * O caminho por nome (Map) continua existindo apenas como *fallback* para
 * globais do módulo, símbolos importados e propriedades de struct — não
 * fazem parte do laço quente e não são atribuídos a slots.
 *
 * O restante do pipeline (identificadores lexicalmente resolvidos pelo
 * Resolver) passa a usar `getAt`/`setAt`, que descem a cadeia de ambientes
 * contando `depth` pais e indexando o array de `slots` — N saltos de ponteiro
 * + índice de array, em vez de `Map.has` + `Map.get` + comparação de string
 * por nível.
 */
export class Environment {
  /** Array de slots: cada variável lexicalmente resolvida ocupa um índice. */
  public slots: any[] = [];

  /** Mapa de fallback alocado sob demanda apenas quando acesso por nome ocorre. */
  private variables?: Map<string, any>;

  constructor(public parent?: Environment, size?: number) {
    this.slots = new Array(size ?? 0);
  }

  // --- Caminho por nome (fallback) ---

  public define(name: string, value: any): void {
    if (!this.variables) this.variables = new Map();
    this.variables.set(name, value);
  }

  public get(name: string): any {
    if (this.variables && this.variables.has(name)) {
      return this.variables.get(name);
    } else if (this.parent) {
      return this.parent.get(name);
    } else {
      throw new Error(`ReferenceError: Identifier '${name}' is not defined`);
    }
  }

  public has(name: string): boolean {
    if (this.variables && this.variables.has(name)) return true;
    if (this.parent) return this.parent.has(name);
    return false;
  }

  public assign(name: string, value: any): void {
    if (this.variables && this.variables.has(name)) {
      this.variables.set(name, value);
    } else if (this.parent) {
      this.parent.assign(name, value);
    } else {
      throw new Error(`ReferenceError: Cannot assign to undefined variable '${name}'`);
    }
  }

  // --- Acesso por slots (endereços (depth, slot) produzidos pelo Resolver) ---

  /**
   * Desce `depth` ambientes a partir de `this` e devolve o ambiente que
   * guarda o slot indicado. `depth` = 0 significa "o ambiente corrente".
   */
  private envAt(depth: number): Environment {
    let env: Environment | undefined = this;
    for (let i = 0; i < depth; i++) {
      const next: Environment | undefined = env ? env.parent : undefined;
      if (!next) {
        throw new Error(`RuntimeError: environment depth ${depth} is not reachable`);
      }
      env = next;
    }
    return env as Environment;
  }

  /**
   * Desce `depth` ambientes a partir de `this` e devolve o slot indicado.
   */
  public getAt(depth: number, slot: number): any {
    return this.envAt(depth).slots[slot];
  }

  /**
   * Escreve no slot indicado, desci `depth` ambientes a partir de `this`.
   */
  public setAt(depth: number, slot: number, val: any): void {
    this.envAt(depth).slots[slot] = val;
  }

  /** Define o slot `slot` no ambiente corrente (usado ao criar bindings por índice). */
  public defineSlot(slot: number, val: any): void {
    this.slots[slot] = val;
  }
}
