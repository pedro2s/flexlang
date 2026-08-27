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
        let serialized = json.stringify(data);
        let parsed = json.parse(serialized);
        i = i + 1;
    }
    print("ok");
}

main();
