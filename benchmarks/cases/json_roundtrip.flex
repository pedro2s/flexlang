// RFC-052 — Serialização/parsing JSON: 1.000 roundtrips
// Usa `match` em vez de `.unwrap()` porque o transpiler emite `unwrap()` como
// `any` (sem type assertion), o que não compila ao passar o valor adiante para
// um parâmetro tipado. Ver walkthrough desta RFC.
import { json } from "encoding/json";

func main() {
    let data = {
        id: 42,
        name: "flexlang",
        version: "0.5.0",
        tags: ["performance", "benchmark", "v0.5"]
    };
    let mut i = 0;
    let mut ok = 0;
    while i < 1000 {
        match json.stringify(data) {
            Result.Ok(serialized) {
                match json.parse(serialized) {
                    Result.Ok(parsed) { ok = ok + 1; },
                    Result.Err(e) { }
                }
            },
            Result.Err(e) { }
        }
        i = i + 1;
    }
    print(ok);
}

main();
