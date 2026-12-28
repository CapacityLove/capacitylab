#!/usr/bin/env bun
// Таблица ёмкости из замеров: bun scripts/capacity-table.ts [--write]. Читает generator/capacity/*.jsonl — вывод
// bench/capacity.sh движка, по файлу на версию — и пишет shared/generator-capacity.json: для движка берётся последний файл.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { capacityTableOf, type CapacityTable } from "../shared/capacity-table.js"

const root = join(import.meta.dirname, "..")
const dir = join(root, "generator/capacity")

/** Текст shared/generator-capacity.json, каким он обязан быть при нынешних файлах результатов. */
export function capacityJson(): Result.Result<string, string> {
  const tables = new Map<string, CapacityTable>()
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : []
  for (const name of files.sort()) {
    const table = capacityTableOf(readFileSync(join(dir, name), "utf8"), `generator/capacity/${name}`)
    if (Result.isFailure(table)) return Result.fail(table.failure)
    const last = tables.get(table.success.engine)
    if (last === undefined || last.measured_at <= table.success.measured_at)
      tables.set(table.success.engine, table.success)
  }
  return Result.succeed(`${JSON.stringify({ tables: [...tables.values()] }, undefined, 2)}\n`)
}

if (import.meta.main) {
  const built = capacityJson()
  if (Result.isFailure(built)) {
    console.error(built.failure)
    process.exit(1)
  }
  if (process.argv.includes("--write")) writeFileSync(join(root, "shared/generator-capacity.json"), built.success)
  else process.stdout.write(built.success)
}
