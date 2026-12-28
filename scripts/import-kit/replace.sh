#!/bin/bash
# 10 строк данных — 10 разных пар id и email, не перемешаны; 1 и 4 потока
. "$(dirname "$0")/env.sh"; P=18951
printf "curl https://shop.example.com/products/42\ncurl https://shop.example.com/orders --json '{\"id\":42,\"text\":\"42\",\"email\":\"alice@example.com\"}'\n" > "$W/a.txt"
load "$W/a.txt" --replace 42=products.id --replace alice@example.com=products.email
bun -e 'await Bun.write(process.argv[1], JSON.stringify(Array.from({length:10},(_,i)=>({id:42+i,email:`u${42+i}@example.com`}))))' "$W/LOAD/data/products.json"
for t in 1 4; do LOADGEN_THREADS=$t STAND=echo blood "$W/LOAD" $P "$W/log" --rps 10 --duration 1s
  bun -e 'const [file,t]=process.argv.slice(1); const r=(await Bun.file(file).text()).trim().split("\n").map(l=>JSON.parse(l)), o=r.filter(x=>x.method=="POST").map(x=>JSON.parse(x.body)); const whole=o.filter(x=>x.email===`u${x.id}@example.com`&&x.text===String(x.id)&&typeof x.id=="number").length, pairs=new Set(o.map(x=>x.id)).size; const good=r.length==20&&whole==10&&pairs==10; console.log(`${good?"ok    ":"РАЗНО "} потоков ${t}: запросов ${r.length}, разных пар ${pairs}, целых ${whole}`); process.exit(good?0:1)' "$W/log" $t || bad=1
done; exit $bad
