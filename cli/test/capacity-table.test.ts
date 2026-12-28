// Таблица ёмкости: собирается только из результатов замера, и по ней выбираются размер и число машин.
import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { admitPlan, machineQuote } from "../../shared/admission.js"
import { CAPACITY_RUNS_MIN, capacityTableOf } from "../../shared/capacity-table.js"
import { capacityFrom, fitsCapacity } from "../../shared/generator-size.js"
import { capacityJson } from "../../scripts/capacity-table.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders } from "./flow-folder.js"

afterEach(removeFlowFolders)

type Change = (step: Record<string, unknown>) => Record<string, unknown> | undefined
const PER_CPU = { keep: 2000, tls: 1000, hold: 10_000, body: 900 }
/** Пять машин каждого размера: три хорошие ступени и плохая; у машины m0 — на 10 % меньше. */
const results = (change: Change = (step) => step) =>
  [1, 2, 4]
    .flatMap((cpus) =>
      Object.entries(PER_CPU).flatMap(([ladder, one]) =>
        Array.from({ length: CAPACITY_RUNS_MIN }, (_, machine) =>
          [0.8, 0.9, 1, 1.1].flatMap((level) => {
            const step = change({
              ...{ engine: "blood", version: "0.5.0", measured_at: "2026-12-26", region: "fra" },
              ...{ machine: `m${machine}`, cpus, memory_mb: cpus * 2048, ladder },
              value: one * cpus * level * (machine === 0 ? 0.9 : 1),
              valid: level < 1.05,
              ...(level < 1.05 ? {} : { reason: "cpu" }),
            })
            return step === undefined ? [] : [JSON.stringify(step)]
          }),
        ).flat(),
      ),
    )
    .join("\n")
const tableOf = (text: string) => capacityTableOf(text, "x.jsonl")

test("таблица в репозитории собрана из результатов, а не поправлена руками", () => {
  const file = join(import.meta.dirname, "../../shared/generator-capacity.json")
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(Result.getOrThrow(capacityJson())))
})

test("в строку идёт худшая из машин; мало машин или размеров — отказ", () => {
  const table = Result.getOrThrow(tableOf(results()))
  expect(table.rows.at(-1)).toEqual({
    ...{ cpus: 4, memory_mb: 8192, runs: 5, limited_by: ["cpu"] },
    ...{ requests_per_s: 7200, new_tls_per_s: 3600, connections: 36_000, mbit_per_s: 3240 },
  })
  const refused = (change: Change) => Result.getOrThrow(Result.flip(tableOf(results(change))))
  expect(refused((step) => (step["machine"] === "m3" ? undefined : step))).toContain("4 machines measured")
  expect(refused((step) => (step["cpus"] === 2 ? undefined : step))).toContain("1, 2 and 4 CPUs")
  expect(refused((step) => ({ ...step, valid: step["machine"] !== "m1" }))).toContain("failed its first step")
  expect(refused((step) => ({ ...step, version: step["cpus"] === 1 ? "0.4.0" : "0.5.0" }))).toContain("one version")
  expect(Result.isFailure(tableOf('{"cpus": 4}'))).toBe(true)
})

test("машина занята не больше чем на 70 % измеренного", () => {
  const capacity = capacityFrom(Result.getOrThrow(tableOf(results())))
  const fits = (requestRate: number, perIterationRate = 0, sessions = 0) =>
    fitsCapacity({ requestRate, perIterationRate, sessions }, 4, capacity)
  expect([fits(5040), fits(5041)]).toEqual([true, false])
  // Половина новых соединений и половина запросов по готовым.
  expect([fits(1260 + 2520, 1260), fits(1270 + 2520, 1270)]).toEqual([true, false])
  expect([fits(1, 0, 25_200), fits(1, 0, 25_201)]).toEqual([true, false])
})

test("machineSize: мал — отказ с нужным размером, велик — платится", () => {
  const read = flowFolder({ load: { model: { kind: "open", nominalRate: 2000 } } })
  const { plan } = Result.getOrThrow(
    compileExecutionSpec(Result.getOrThrow(read), {
      target: "https://shop.example.com",
      engine: "blood",
      duration: 60,
    } as never),
  )
  const quote = (machineSize?: 1 | 2 | 4, machines?: number) =>
    Result.map(admitPlan(plan, { engine: "blood", machineSize, machines }), machineQuote)
  const refused = Result.getOrThrow(Result.flip(quote(1)))
  expect([refused.code, refused.details]).toEqual(["machine_too_small", { machine_size: 1, machine_size_needed: 4 }])
  expect(refused.message).toContain("Set machineSize to 4")
  expect(Result.getOrThrow(quote())).toMatchObject({ cpus: 4, machines: 1 })
  expect(Result.getOrThrow(quote(2, 2))).toMatchObject({ cpus: 2, machines: 2 })
  expect(Result.getOrThrow(quote(4, 2)).creditsPerMinute).toBe(8)
})

test("machineSize папки: 1, 2 или 4, в отпечаток не входит", () => {
  const read = (load: Record<string, unknown>) => flowFolder({ load })
  expect(JSON.stringify(read({ machineSize: 3 }))).toContain("1, 2 or 4")
  const [plain, sized] = [read({}), read({ machineSize: 4 })].map((folder) => Result.getOrThrow(folder))
  expect(sized!.machineSize).toBe(4)
  expect(sized!.digest).toBe(plain!.digest)
})
