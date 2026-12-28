// Пропущенное поле: отказ называет поле, место и строку и в структурном сценарии, и в простом.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"

function why({
  structured,
  row = "data: users",
  unit = "one: a, many: b",
}: Readonly<{ structured: boolean; row?: string; unit?: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-missing-"))
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data", "users.csv"), "id\n1\n")
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\ndata: {users: data/users.csv}\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions: [{name: shop, url: ./a.yaml, type: openapi}]
workflows:
  - workflowId: buy
    summary: buy
    inputs: {type: object, properties: {who: {}}}
    steps:
      - stepId: login
        operationPath: "{$sourceDescriptions.shop.url}#/paths/~1login/post"
        parameters: [{name: u, in: query, value: "$inputs.who#/id"}]
        successCriteria: [{condition: "$statusCode == 200"}]
${structured ? '      - {stepId: sum, x-capacitylab-load: {set: {a: "1"}}}\n' : "\n"}x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {${unit}}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
  inputs:
    buy:
      who: {kind: row, ${row}}
`,
  )
  const read = readLoadFolder(dir)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}

test("a missing field is named with its place and line", () => {
  for (const structured of [true, false])
    expect(why({ structured })).toContain(
      "/LOAD/shop.arazzo.yaml/x-capacitylab-load/inputs/buy/who/order: Missing key `order` (line 23)",
    )
  expect(why({ structured: true, unit: "one: a", row: "data: users, order: random" })).toMatch(
    /Missing key `many` \(line 19\)/u,
  )
})
