// RFC-052 — Serialização/parsing JSON: 1.000 roundtrips
import { json } from "encoding/json";

func main() {
    let data = {
        id: 42,
        name: "flexlang",
        version: "0.5.0",
        tags: ["performance", "benchmark", "v0.5"]
    };
    let mut i = 0;
    while i < 1000 {
        let serialized = json.stringify(data).expect("valor ausente");
        let parsed = json.parse(serialized).expect("valor ausente");
        i = i + 1;
    }
    print("ok");
}

main();
