// Несколько адресов цели: из `sources.<имя>.balance` в план, отказы и строка отчёта.
import { afterEach, expect, test } from "bun:test"
import { Result } from "effect"
import { compileExecutionSpec, estimateTargets } from "../spec.js"
import { flowFolder, removeFlowFolders } from "./flow-folder.js"
import { targetAddressLines } from "../../shared/analysis/run-notes.js"
import { targetUrls } from "../../shared/target-urls.js"

afterEach(removeFlowFolders)

const A = "https://a.example.com"
const B = "https://b.example.com"
const compiled = (balance: unknown, options: { target?: string; targets?: Record<string, string> } = {}) => {
  const read = flowFolder({ load: { sources: { shop: { balance } } } })
  if (Result.isFailure(read)) return JSON.stringify(read.failure)
  const folder = read.success
  const built = compileExecutionSpec(folder, { targets: estimateTargets(folder), ...options, engine: "blood" })
  return Result.isFailure(built) ? built.failure : built.success.plan
}
const plan = (...args: Parameters<typeof compiled>) => {
  const built = compiled(...args)
  if (typeof built === "string") throw new Error(built)
  return built
}

test("доходит до плана без --target", () => {
  const built = plan([{ url: `${A}/` }, { url: B, weight: 3 }])
  expect(built.targets).toEqual({ shop: A })
  expect(built.targetPools).toEqual({
    shop: [
      { url: A, weight: 1 },
      { url: B, weight: 3 },
    ],
  })
  expect(built.targetOptions).toBeUndefined()
  expect(built.requires).toContain("load-model.target-balancing")
  expect(targetUrls(built)).toEqual([A, B])
})

test("--target заменяет весь список", () => {
  expect(plan([{ url: A }, { url: B }], { targets: { shop: "https://c.example.com" } }).targetPools).toBeUndefined()
  expect(plan([{ url: A }, { url: B }], { target: "https://c.example.com" }).targetPools).toBeUndefined()
})

test("отказы", () => {
  expect(compiled([{ url: `${A}/shop` }])).toContain("without a path")
  expect(compiled([{ url: A }, { url: `${A}:443` }])).toContain("listed twice")
  expect(compiled([{ url: A, weight: 0 }])).toContain("weight")
  expect(compiled(Array.from({ length: 9 }, (_, n) => ({ url: `https://h${n}.example.com` })))).toContain("9 hosts")
})

test("строка отчёта", () => {
  const row = {
    target: "shop",
    url: B,
    iterations: 500,
    requests: 1500,
    failed: 0,
    latency_ms: { med: 1, p95: 2, p99: 3 },
  }
  expect(targetAddressLines({ target_addresses: [row, { ...row, failed: 1500 }] })).toEqual([
    `shop ${B}  500 iterations, 1 500 requests, errors 0.00%, p95 2 ms`,
    `shop ${B}  500 iterations, 1 500 requests, every request failed, p95 2 ms`,
  ])
})
