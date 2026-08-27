func main() {
    let mut s = "";
    let mut i = 0;
    while i < 5000 {
        s = "${s}item_${i},";
        i = i + 1;
    }
    print(s.len());
}

main();
