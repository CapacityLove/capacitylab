// Граница контекста «Анализ прогона» (shared/analysis/): сводка, вердикты, выводы, сравнение и отчёт — чистые функции
// над результатом прогона. Они не знают о деньгах, доступе, D1, Worker и CLI: импортируют только effect, свои файлы и
// язык плана (план, лимиты, общие поля схем, чтение JSON, единицы кабинета). Те файлы, в свою очередь, сами не
// импортируют анализ, так что зависимость идёт в одну сторону.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, normalize, relative } from "node:path"
import { describe, expect, it } from "vitest"

const root = join(import.meta.dirname, "..")
const ANALYSIS = "shared/analysis"
const ALLOWED = [
  "shared/load-plan.ts",
  "shared/run-limits.ts",
  "shared/schema-fields.ts",
  "shared/json-readers.ts",
  "shared/views/units.ts",
]

const tsFiles = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  )

const importsOf = (file: string): string[] =>
  [
    ...readFileSync(join(root, file), "utf8").matchAll(
      /^(?:import|export)\b[^"';]*?from\s*["']([^"']+)["']|^import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm,
    ),
  ].map((m) => (m[1] ?? m[2] ?? m[3])!)

const resolved = (file: string, spec: string) => normalize(join(dirname(file), spec)).replace(/\.(js|ts)$/, "") + ".ts"

describe("контекст анализа прогона", () => {
  it("импортирует только effect, свои файлы и язык плана", () => {
    const outside = tsFiles(ANALYSIS).flatMap((file) =>
      importsOf(file)
        .filter((spec) => !(spec === "effect" || spec.startsWith("effect/")))
        .map((spec) => ({ file, spec, target: spec.startsWith(".") ? resolved(file, spec) : spec }))
        .filter(({ target }) => !target.startsWith(`${ANALYSIS}/`) && !ALLOWED.includes(target)),
    )
    expect(outside).toEqual([])
  })

  it("язык плана не импортирует анализ", () => {
    const back = ALLOWED.flatMap((file) =>
      importsOf(file)
        .filter((spec) => spec.startsWith("."))
        .filter((spec) => relative(ANALYSIS, resolved(file, spec)).split("/")[0] !== ".."),
    )
    expect(back).toEqual([])
  })
})
