// Teste 60: RFC-050 — wildcard `_` em match (o último braço)
enum Status {
    Aprovado(String),
    Recusado(String),
    Pendente
}

func f(s: Status) -> Void {
    match s {
        Status.Aprovado(m) { print(m); },
        Status.Recusado(m) { print(m); },
        _ { print("outro"); }
    }
}

let s1 = Status.Aprovado("ok");
let s2 = Status.Recusado("errado");
let s3 = Status.Pendente;
f(s1);
f(s2);
f(s3);
