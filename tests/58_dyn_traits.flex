// Teste 58: trait como tipo — dispatch dinâmico (RFC-048)
// Caso de uso de referência do PRD §3.1: arquitetura hexagonal real.
// Porta genérica + dois adaptadores, trocáveis sem tocar no domínio.
trait Repository<T> {
    func find_by_id(id: Int) -> T;
}

struct Account { id: Int, balance: Int }

struct PostgresAccountRepo { prefix: Int }
impl Repository<Account> for PostgresAccountRepo {
    func find_by_id(self, id: Int) -> Account {
        return Account { id: id, balance: self.prefix + id };
    }
}

struct InMemoryAccountRepo { seed: Int }
impl Repository<Account> for InMemoryAccountRepo {
    func find_by_id(self, id: Int) -> Account {
        return Account { id: id, balance: self.seed };
    }
}

// Serviço de domínio depende da PORTA, nunca do adaptador.
struct TransferService { repo: dyn Repository<Account> }

impl TransferService {
    func saldo(self, id: Int) -> Int {
        let conta = self.repo.find_by_id(id);
        return conta.balance;
    }
}

let producao = TransferService { repo: PostgresAccountRepo { prefix: 1000 } };
print(producao.saldo(7));

let teste = TransferService { repo: InMemoryAccountRepo { seed: 42 } };
print(teste.saldo(7));

// --- despacho dinâmico heterogêneo e mutação através de dyn ---
trait Shape { func area() -> Int; }
struct Circle { r: Int }
struct Square { side: Int }
impl Shape for Circle { func area(self) -> Int { return 3 * self.r * self.r; } }
impl Shape for Square { func area(self) -> Int { return self.side * self.side; } }

let formas: [dyn Shape] = [Circle { r: 2 }, Square { side: 3 }];
for f in formas {
    print(f.area());
}

trait Counter { func bump(); }
struct Hits { n: Int }
impl Counter for Hits { func bump(mut self) { self.n = self.n + 1; } }

func run(c: dyn Counter) { c.bump(); }
let mut h = Hits { n: 0 };
run(h);
run(h);
print(h.n);
