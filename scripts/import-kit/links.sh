#!/bin/bash
# запись сессии → импорт без правки проходит на новой сессии; папка с --no-correlate — после `correlate --apply` доходит до связи, которую решает человек
. "$(dirname "$0")/env.sh"; P=18991; H=http://127.0.0.1:$P
start session $P "$W/a"; node "$KIT/record.mjs" $H "$W/one.har" && node "$KIT/record.mjs" $H "$W/two.har" || fail "запись"; stop
once() { STAND=session blood "$W/LOAD" $P "$W/log" --smoke; local all ok; all=$(wc -l < "$W/log"); ok=$(grep -c '"status":[23]' "$W/log"); [ "$all" = 6 ] && [ "$ok" = 6 ] && echo "ok     $1: 6 запросов из 6" || { fail "$1: принято $ok из $all"; cat "$W/log"; }; }
# ни одного значения сессии в папке, отчёте и выводе
clean() { bun -e 'const [har, ...files] = process.argv.slice(1); const own = [...(await Bun.file(har).text()).matchAll(/[0-9a-f]{16,}|[0-9a-f-]{36}/g)].map((m) => m[0]); for (const f of files) { const text = await Bun.file(f).text(); if (own.some((v) => text.includes(v))) { console.log("ПРОВАЛ значение сессии в", f); process.exit(1) } }' "$W/one.har" "$W/imp" "$W/report.json" "$W/LOAD/scenario.arazzo.yaml" || bad=1; }
load "$W/one.har" --report "$W/report.json"; grep -E '^links|^without' "$W/imp"; clean; once "импорт"
rm "$W/report.json"; load "$W/one.har" --pair "$W/two.har" --report "$W/report.json"; clean; once "две записи"
load "$W/one.har" --no-correlate; start session $P "$W/a"
(secrets "$W/env" x; CAPACITYLAB_ENGINE_BIN=$ENGINE cli correlate "$W/LOAD" --target "$H" --engine-file "$ENGINE" > "$W/plan" 2>&1; for _ in 1 2 3 4 5; do cli correlate "$W/LOAD" --target "$H" --engine-file "$ENGINE" --apply > "$W/links" 2>&1 || cat "$W/links"; grep -E '^(sure|question)' "$W/links"; grep -q written "$W/links" || break; done); stop
# Связь с обычным именем (`id`) correlate не пишет, а оставляет вопросом: записанное значение может быть постоянным.
# Без ответа человека проходят шаги до неё, а сам заказ стенд не узнаёт: пять запросов, отказ только последнему.
grep -qE '^question get_api_orders: .* → get_api_orders_id path id' "$W/links" || fail "correlate --apply: нет вопроса про номер заказа"
STAND=session blood "$W/LOAD" $P "$W/log" --smoke
got=$(bun -e 'const log = (await Bun.file(process.argv[1]).text()).trim().split("\n").map((line) => JSON.parse(line)); console.log(log.map(({ status }) => status).join(" "), log.at(-1).url.replace(/[^/]+$/, "ID"))' "$W/log")
[ "$got" = "200 302 200 200 403 /api/orders/ID" ] && echo "ok     correlate --apply: связаны все шаги до номера заказа" || { fail "correlate --apply: $got"; cat "$W/log"; }
exit $bad
