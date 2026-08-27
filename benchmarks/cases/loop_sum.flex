func main() {
    let mut sum = 0;
    let mut i = 0;
    while i < 1000000 {
        sum = sum + i;
        i = i + 1;
    }
    print(sum);
}

main();
