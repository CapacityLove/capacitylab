# Корпус движка

Общая правда о семантике workflow движка на Go и контрактов TS (openspec/changes/archive/2026-12-13-own-generator,
требование «Workflow semantics equal the TypeScript contracts», design.md «Общий корпус»).

- `golden/workflows.json`: одна итерация workflow плана `capacitylab.load-plan/1` против заготовленных
  ответов цели (по порядку запросов). `expect` — что делает движок: запросы без `traceparent`, учёт
  каждого запроса (`failed`, `reason`, `refused`), исход итерации, выходы setup.
- `golden/expressions.json`: выражения времени исполнения (`$response.*`, `$request.*`, селекторы JSONPath,
  JSON Pointer и XPath), сравнения условий и подстановка `{$...}`.
- `golden/search-decisions.json`, `golden/early-unstable.json` и `golden/queue-buildup.json`: knee-aware разгон, ранний `unstable` и ползущий рост очереди; читают `go test ./internal/search|./internal/runner`, а `queue-buildup.json` — ещё и `vitest` (паритет Go ↔ TS).
- `golden/leaf-ids.json`: id шага структурной программы — `workflowLeafId` компилятора и `leafID` движка
  (`test/engine-limits.test.ts` и `go test ./internal/workflow`).
- `golden/stage-verdicts.json`: вердикт ступени — ступень `summary/2`, SLO, длительность и недостоверные секунды →
  исход (`verdict.Stage` в Go, `stageVerdict` в `shared/verdict.ts`). Входы пишет человек, `expect` —
  `go test ./internal/verdict -update`; `bun test cli/test/stage-verdict-corpus.test.ts` сверяет TS.
- `rfc9535-cts/`: официальный набор тестов JSONPath RFC 9535
  ([jsonpath-compliance-test-suite](https://github.com/jsonpath-standard/jsonpath-compliance-test-suite),
  коммит `9c3681e0822c4ac3c806c5c9b07c3737bc7d82be`, лицензия BSD-2 в `LICENSE`).

`golden/*` пишет `bun run engine-corpus` в два шага: `bun test` пишет входы из случаев
`cli/test/engine-corpus-cases.ts` (план — от настоящего компилятора), `go test -update` дописывает ожидаемое
движка (`expect`, `value`/`absent`/`error`). Изменение ожидаемого человек проверяет в диффе PR. Без записи
`bun test` сверяет входы с компилятором и выборку `shared/program` с ожидаемым, `go test` — движок с
ожидаемым. Где JSONPath CLI расходится с RFC 9535 — список в `cli/test/engine-corpus.test.ts`.
