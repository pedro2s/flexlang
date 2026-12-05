// Teste 63: enum do usuário não ganha combinadores por engano.
enum Status {
    Ativo,
    Inativo
}

let status: Status = Status.Ativo;
print(status.qualquer());
