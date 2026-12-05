func main() {
    let mut arr: [Int] = [];
    let mut i = 0;
    while i < 10000 {
        arr.push(i);
        i = i + 1;
    }
    let mapped = arr.map(|x| { return x * 2; });
    let filtered = mapped.filter(|x| { return x % 4 == 0; });
    let mut total = 0;
    for x in filtered {
        total = total + x;
    }
    print(total);
}

main();
