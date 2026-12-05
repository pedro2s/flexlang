// Teste 60: combinadores de Result e Option (RFC-049)
// Cobre §3.1/§3.2, avaliação estrita/preguiçosa e o encadeamento §3.3.

struct Conta {
    saldo: Int
}

enum RepoError {
    Offline,
    NaoAchou
}

enum DomainError {
    Infra(RepoError),
    NaoEncontrado(String)
}

struct Repo {
    achou: Bool
}

func find_by_id(repo: Repo, id: String) -> Result<Option<Conta>, RepoError> {
    if repo.achou {
        return Result.Ok(Option.Some(Conta { saldo: 42 }));
    }
    return Result.Ok(Option.None);
}

func obter_saldo(repo: Repo, id: String) -> Result<Int, DomainError> {
    let conta = find_by_id(repo, id).map_err(|e| { return DomainError.Infra(e); })?.ok_or(DomainError.NaoEncontrado(id))?;
    return Result.Ok(conta.saldo);
}

func metade(x: Int) -> Option<Int> {
    if x % 2 == 0 {
        return Option.Some(x / 2);
    }
    return Option.None;
}

func dobrar_positivo(x: Int) -> Result<Int, String> {
    if x > 0 {
        return Result.Ok(x * 2);
    }
    return Result.Err("negativo");
}

func marca_avaliado() -> Int {
    print("arg avaliado");
    return 7;
}

let some: Option<Int> = Option.Some(10);
let none: Option<Int> = Option.None;

print(some.is_some());
print(some.is_none());
print(none.is_some());
print(none.is_none());

print(some.map(|x| { return x + 1; }).unwrap_or(-1));
print(none.map(|x| { return x + 1; }).unwrap_or(-1));

print(Option.Some(8).and_then(|x| { return metade(x); }).unwrap_or(-1));
print(Option.Some(3).and_then(|x| { return metade(x); }).is_none());
print(none.and_then(|x| { return metade(x); }).unwrap_or(-1));

print(Option.Some(4).filter(|x| { return x > 2; }).unwrap_or(0));
print(Option.Some(1).filter(|x| { return x > 2; }).unwrap_or(0));
print(none.filter(|x| { return x > 2; }).unwrap_or(0));

print(some.unwrap_or(999));
print(none.unwrap_or(999));
print(some.unwrap_or(marca_avaliado()));

print(some.unwrap_or_else(|| { print("closure executada"); return 999; }));
print(none.unwrap_or_else(|| { print("closure executada"); return 999; }));

print(some.expect("nao pode faltar"));

match some.ok_or("ausente") {
    Result.Ok(v) { print(v); },
    Result.Err(e) { print(e); }
}
match none.ok_or("ausente") {
    Result.Ok(v) { print(v); },
    Result.Err(e) { print(e); }
}

let ok: Result<Int, String> = Result.Ok(2);
let err: Result<Int, String> = Result.Err("falhou");

print(ok.is_ok());
print(ok.is_err());
print(err.is_ok());
print(err.is_err());

print(ok.map(|x| { return x * 10; }).unwrap_or(-1));
print(err.map(|x| { return x * 10; }).unwrap_or(-1));

match ok.map_err(|e| { return "erro: ${e}"; }) {
    Result.Ok(v) { print(v); },
    Result.Err(e) { print(e); }
}
match err.map_err(|e| { return "erro: ${e}"; }) {
    Result.Ok(v) { print(v); },
    Result.Err(e) { print(e); }
}

print(ok.and_then(|x| { return dobrar_positivo(x); }).unwrap_or(-1));
print(err.and_then(|x| { return dobrar_positivo(x); }).unwrap_or(-1));
print(Result.Ok(-1).and_then(|x| { return dobrar_positivo(x); }).unwrap_or(-1));

print(ok.unwrap_or(99));
print(err.unwrap_or(99));
print(err.unwrap_or_else(|e| { print("erro tratado: ${e}"); return 5; }));
print(ok.unwrap_or_else(|e| { print("nao deveria"); return 5; }));

print(ok.ok().unwrap_or(-1));
print(err.ok().unwrap_or(-1));
print(ok.expect("nao pode faltar"));

match obter_saldo(Repo { achou: true }, "c1") {
    Result.Ok(v) { print("saldo:"); print(v); },
    Result.Err(e) { print("erro inesperado"); }
}
match obter_saldo(Repo { achou: false }, "c1") {
    Result.Ok(v) { print("nao esperado"); },
    Result.Err(e) {
        match e {
            DomainError.Infra(origem) { print("infra"); },
            DomainError.NaoEncontrado(id) { print("nao encontrado:"); print(id); }
        }
    }
}
