// Миграция 0038 пересобирает agent_jobs, run_parts и scheduled_runs ради CHECK статуса: строки, индексы и
// внешние ключи остаются. База — SQLite в памяти на миграциях до неё; файл идёт одной транзакцией, как у D1.
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"

const files = readdirSync("migrations")
  .filter((name) => name.endsWith(".sql"))
  .sort()
const at = files.findIndex((name) => name.startsWith("0038_"))

function apply(db: DatabaseSync, name: string) {
  db.exec("BEGIN")
  for (const statement of readFileSync(`migrations/${name}`, "utf8").split("--> statement-breakpoint"))
    db.exec(statement)
  db.exec("COMMIT")
}

/** Строка со значением в каждой колонке: потерянная или перепутанная при переносе колонка видна сравнением. */
function fill(db: DatabaseSync, table: string, given: Record<string, string | number | null>) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>
  const values = columns.map(
    ({ name, type }, i) => given[name] ?? (type.toLowerCase() === "text" ? `${name}-v` : i + 1),
  )
  db.prepare(
    `INSERT INTO ${table} (${columns.map(({ name }) => name).join(", ")}) VALUES (${values.map(() => "?").join(", ")})`,
  ).run(...values)
}

function seeded() {
  const db = new DatabaseSync(":memory:")
  db.exec("PRAGMA foreign_keys = ON")
  for (const name of files.slice(0, at)) apply(db, name)
  fill(db, "keys", { id: "key" })
  fill(db, "access_keys", { id: "ak", key_id: "key" })
  fill(db, "runs", { id: "run", key_id: "key", access_key_id: "ak", status: "done" })
  for (const [i, status] of ["starting", "ready", "running", "done", "lost"].entries())
    fill(db, "run_parts", { run_id: "run", part: i, token_hash: `t${i}`, status })
  for (const status of ["queued", "running", "finished", "expired"])
    fill(db, "agent_jobs", { id: status, run_id: "run", status })
  for (const status of ["scheduled", "launching", "started", "failed", "cancelled"])
    fill(db, "scheduled_runs", { id: status, idempotency_key: status, key_id: "key", access_key_id: "ak", status })
  return db
}

const tables = ["run_parts", "agent_jobs", "scheduled_runs"]
const rowsOf = (db: DatabaseSync) => tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all())
const linksOf = (db: DatabaseSync) =>
  tables
    .flatMap((table) => db.prepare(`SELECT '${table}' AS child, * FROM pragma_foreign_key_list('${table}')`).all())
    .map((link) => `${link.child}.${link.from} → ${link.table}.${link.to}`)
    .sort()
const indexesOf = (db: DatabaseSync) =>
  tables
    .flatMap((table) => db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>)
    .map((row) => row.name)
    .sort()

describe("миграция 0038", () => {
  it("сохраняет строки, индексы и внешние ключи", () => {
    const db = seeded()
    const [rows, links, indexes] = [rowsOf(db), linksOf(db), indexesOf(db)]
    apply(db, files[at]!)
    expect(rowsOf(db)).toEqual(rows)
    expect(linksOf(db)).toEqual(links)
    const renamed = indexes.map((name) => (name === "agent_jobs_region_status" ? "agent_jobs_status_region" : name))
    expect(indexesOf(db)).toEqual(renamed.sort())
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it.each(tables)("%s: чужой статус отклоняет база", (table) => {
    const db = seeded()
    apply(db, files[at]!)
    expect(() => db.exec(`UPDATE ${table} SET status = 'unknown'`)).toThrow(/CHECK constraint failed/)
  })
})
