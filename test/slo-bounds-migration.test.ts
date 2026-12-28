// Миграция 0042 переводит условия SLO в сохранённых прогонах и запланированных запусках на `bounds`: после неё
// их читает схема плана, а доля ошибок, области и строки без условий не меняются.
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { StopConditions } from "../shared/load-plan"

const files = readdirSync("migrations")
  .filter((name) => name.endsWith(".sql"))
  .sort()
const at = files.findIndex((name) => name.startsWith("0042_"))

function apply(db: DatabaseSync, name: string) {
  for (const statement of readFileSync(`migrations/${name}`, "utf8").split("--> statement-breakpoint"))
    db.exec(statement)
}

const former = {
  windowSeconds: 20,
  conditions: [
    { label: "SLO < 5%", latencyPercentile: 95, latencyMaxMs: 800, errorRatio: 0.05 },
    {
      label: "chat",
      firstEventPercentile: 99,
      firstEventMaxMs: 2000,
      firstTextPercentile: 90,
      firstTextMaxMs: 2500,
      firstToolPercentile: 50,
      firstToolMaxMs: 3000,
      tpotPercentile: 95,
      tpotMaxMs: 50,
      turnPercentile: 95,
      turnMaxMs: 1500,
      replyPercentile: 95,
      replyMaxMs: 500,
      operations: ["chat"],
    },
    { label: "errors", errorRatio: 0.01, workflows: ["buy"] },
  ],
}
const current = {
  windowSeconds: 20,
  conditions: [
    { label: "SLO < 5%", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }], errorRatio: 0.05 },
    {
      label: "chat",
      bounds: [
        { metric: "first_event", percentile: 99, maxMs: 2000 },
        { metric: "first_text", percentile: 90, maxMs: 2500 },
        { metric: "first_tool", percentile: 50, maxMs: 3000 },
        { metric: "tpot", percentile: 95, maxMs: 50 },
        { metric: "turn", percentile: 95, maxMs: 1500 },
        { metric: "reply", percentile: 95, maxMs: 500 },
      ],
      operations: ["chat"],
    },
    { label: "errors", bounds: [], errorRatio: 0.01, workflows: ["buy"] },
  ],
}

function fill(db: DatabaseSync, table: string, given: Record<string, string | null>) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>
  const values = columns.map(({ name, type }, i) =>
    name in given ? given[name]! : type.toLowerCase() === "text" ? `${name}-v` : i + 1,
  )
  db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`).run(...values)
}

describe("миграция 0042", () => {
  it("переводит условия прежнего формата и не трогает остальное", () => {
    const db = new DatabaseSync(":memory:")
    for (const name of files.slice(0, at)) apply(db, name)
    db.exec("PRAGMA foreign_keys = OFF")
    const run = (id: string, spec: object) =>
      fill(db, "runs", { id, key_id: id, status: "done", spec: JSON.stringify(spec) })
    run("old", { rps: 5, stop_conditions: former, tags: ["a"] })
    run("plain", { rps: 5 })
    const scheduled = (id: string, request: object | null) =>
      fill(db, "scheduled_runs", {
        id,
        key_id: id,
        idempotency_key: id,
        status: request === null ? "started" : "scheduled",
        request: request && JSON.stringify(request),
      })
    scheduled("old", { region: "fra", spec: { stopConditions: former, workflows: [] } })
    scheduled("stored", { spec: { $r2: "specs/x.json" } })
    scheduled("started", null)

    apply(db, files[at]!)

    // Повтор чинит строки, записанные старым Worker после миграции, и не трогает уже переведённые.
    run("late", { stop_conditions: former })
    apply(db, files[at]!)

    const read = (table: string, column: string) =>
      Object.fromEntries(
        (db.prepare(`SELECT id, ${column} AS json FROM ${table}`).all() as Array<{ id: string; json: string }>).map(
          (row) => [row.id, JSON.parse(row.json)],
        ),
      )
    expect(read("runs", "spec")).toEqual({
      old: { rps: 5, stop_conditions: current, tags: ["a"] },
      plain: { rps: 5 },
      late: { stop_conditions: current },
    })
    expect(read("scheduled_runs", "request")).toEqual({
      old: { region: "fra", spec: { stopConditions: current, workflows: [] } },
      stored: { spec: { $r2: "specs/x.json" } },
      started: null,
    })
    expect(Schema.decodeUnknownSync(StopConditions, { onExcessProperty: "error" })(current)).toEqual(current)
  })
})
