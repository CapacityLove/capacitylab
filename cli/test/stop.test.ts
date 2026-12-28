import { expect, test } from "bun:test"
import { Result } from "effect"
import { parseSlo } from "../search.js"
import { flagLimit, limitFlag } from "../stop-limits.js"
import { parseSessionDurationMs, parseStopBlock, parseStopWhen } from "../stop.js"

const scope = { workflows: ["browse", "checkout"], operations: ["list", "login", "pay", "health"] }
const at = "/shop.arazzo.yaml/x-capacitylab-load/stop"
const issues = (raw: unknown) => {
  const parsed = parseStopBlock(raw, scope, at)
  return Result.isFailure(parsed) ? parsed.failure : []
}

test("a stop block resolves include/exclude into explicit lists and keeps the default window", () => {
  expect(
    parseStopBlock(
      {
        when: [
          { name: "pay", p99: "2s", errors: 0.02, operations: ["pay"] },
          { p95: 800, exclude: { operations: ["health"] } },
        ],
      },
      scope,
      at,
    ),
  ).toEqual(
    Result.succeed({
      windowSeconds: 20,
      conditions: [
        {
          label: "pay",
          bounds: [{ metric: "latency", percentile: 99, maxMs: 2000 }],
          errorRatio: 0.02,
          operations: ["pay"],
        },
        {
          label: "operations list, login, pay",
          bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
          operations: ["list", "login", "pay"],
        },
      ],
    }),
  )
})

test("a stop block refuses unknown names, two percentiles, empty scope, bad values and unknown keys", () => {
  expect(issues({ when: [{ errors: "5%", workflows: ["cart"] }] })).toEqual([
    { pointer: `${at}/when/0/workflows`, message: 'Unknown workflow "cart" (known: browse, checkout)' },
  ])
  expect(issues({ when: [{ p95: "1s", p99: "2s" }] })[0]?.message).toContain("at most one latency percentile")
  expect(
    issues({ when: [{ errors: "5%", workflows: ["browse"], exclude: { workflows: ["browse"] } }] })[0]?.message,
  ).toContain("excludes every request")
  expect(issues({ when: [{ errors: "150%" }] })[0]?.pointer).toBe(`${at}/when/0/errors`)
  expect(issues({ when: [{ p95: "fast" }] })[0]?.pointer).toBe(`${at}/when/0/p95`)
  expect(issues({ window: "2s", when: [{ errors: "5%" }] })[0]?.pointer).toBe(`${at}/window`)
  expect(issues({ when: [{ name: "x" }] })[0]?.message).toContain(
    "declares a latency percentile, errors, checks, first_event, first_text, first_tool, tpot, turn or reply",
  )
  expect(issues({ when: [{ errors: "5%", typo: 1 }] })[0]?.message).toContain("Invalid stop block")
  expect(issues({ when: [] })[0]?.message).toContain("Invalid stop block")
})

test("a stop block takes first_event and reply as one percentile each", () => {
  expect(parseStopBlock({ when: [{ reply: { p95: "500ms" }, first_event: { p99: "2s" } }] }, scope, at)).toEqual(
    Result.succeed({
      windowSeconds: 20,
      conditions: [
        {
          label: "all requests",
          bounds: [
            { metric: "first_event", percentile: 99, maxMs: 2000 },
            { metric: "reply", percentile: 95, maxMs: 500 },
          ],
        },
      ],
    }),
  )
  expect(issues({ when: [{ reply: { p95: "1s", p99: "2s" } }] })[0]?.message).toContain("reply is one percentile")
})

test("first_event in stop conditions is refused when there are no streaming steps or non-SSE operations are targeted", () => {
  const noStream = parseStopBlock(
    { when: [{ first_event: { p95: "2s" } }] },
    { ...scope, streamOperations: [], streamWorkflows: [] },
    at,
  )
  expect(Result.isFailure(noStream) && noStream.failure[0]?.message).toContain(
    "first_event applies only to streaming steps",
  )

  const withStream = {
    workflows: ["chat_flow", "auth_flow"],
    operations: ["login", "suggest", "chat"],
    streamOperations: ["suggest", "chat"],
    streamWorkflows: ["chat_flow"],
  }
  // Targeting only SSE steps passes.
  expect(
    Result.isSuccess(parseStopBlock({ when: [{ first_event: { p95: "2s" }, operations: ["chat"] }] }, withStream, at)),
  ).toBe(true)
  expect(
    Result.isSuccess(
      parseStopBlock({ when: [{ first_event: { p95: "2s" }, exclude: { operations: ["login"] } }] }, withStream, at),
    ),
  ).toBe(true)
  // Targeting a non-SSE step fails.
  const badOp = parseStopBlock({ when: [{ first_event: { p95: "2s" }, operations: ["login"] }] }, withStream, at)
  expect(Result.isFailure(badOp) && badOp.failure[0]?.message).toContain("first_event applies only to streaming steps")
  // Excluding one SSE step while leaving an HTTP step also fails.
  const badExclude = parseStopBlock(
    { when: [{ first_event: { p95: "2s" }, exclude: { operations: ["chat"] } }] },
    withStream,
    at,
  )
  expect(Result.isFailure(badExclude) && badExclude.failure[0]?.message).toContain("not login")
  // Targeting a workflow with no SSE steps fails.
  const badWf = parseStopBlock({ when: [{ first_event: { p95: "2s" }, workflows: ["auth_flow"] }] }, withStream, at)
  expect(Result.isFailure(badWf) && badWf.failure[0]?.message).toContain("first_event applies only to streaming steps")
})

test("turn stop bounds require voice steps and parse --stop-when", () => {
  expect(parseStopBlock({ when: [{ turn: { p95: "2s" } }] }, scope, at)).toEqual(
    Result.succeed({
      windowSeconds: 20,
      conditions: [{ label: "all requests", bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }] }],
    }),
  )
  const noVoice = parseStopBlock(
    { when: [{ turn: { p95: "2s" } }] },
    { ...scope, voiceOperations: [], voiceWorkflows: [] },
    at,
  )
  expect(Result.isFailure(noVoice) && noVoice.failure[0]?.message).toContain(
    "turn applies only to voice steps (x-capacitylab-voice)",
  )
  const withVoice = {
    workflows: ["call_flow", "auth_flow"],
    operations: ["login", "call"],
    voiceOperations: ["call"],
    voiceWorkflows: ["call_flow"],
  }
  expect(
    Result.isSuccess(parseStopBlock({ when: [{ turn: { p95: "2s" }, operations: ["call"] }] }, withVoice, at)),
  ).toBe(true)
  const badOp = parseStopBlock({ when: [{ turn: { p95: "2s" }, operations: ["login"] }] }, withVoice, at)
  expect(Result.isFailure(badOp) && badOp.failure[0]?.message).toContain("not login")
  expect(Result.getOrThrow(parseStopWhen("turn_p95>2s"))).toEqual({
    kind: "conditions",
    condition: { bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }] },
  })
})

test("first_text and first_tool stop bounds require streaming steps and parse --stop-when", () => {
  expect(parseStopBlock({ when: [{ first_text: { p95: "1s" }, first_tool: { p95: "3s" } }] }, scope, at)).toEqual(
    Result.succeed({
      windowSeconds: 20,
      conditions: [
        {
          label: "all requests",
          bounds: [
            { metric: "first_text", percentile: 95, maxMs: 1000 },
            { metric: "first_tool", percentile: 95, maxMs: 3000 },
          ],
        },
      ],
    }),
  )
  const noStream = parseStopBlock(
    { when: [{ first_tool: { p95: "2s" } }] },
    { ...scope, streamOperations: [], streamWorkflows: [] },
    at,
  )
  expect(Result.isFailure(noStream) && noStream.failure[0]?.message).toContain(
    "first_tool applies only to streaming steps",
  )
  const withStream = {
    workflows: ["chat_flow", "auth_flow"],
    operations: ["login", "suggest", "chat"],
    streamOperations: ["suggest", "chat"],
    streamWorkflows: ["chat_flow"],
  }
  expect(
    Result.isSuccess(parseStopBlock({ when: [{ first_text: { p95: "1s" }, operations: ["chat"] }] }, withStream, at)),
  ).toBe(true)
  const badWf = parseStopBlock({ when: [{ first_tool: { p95: "2s" }, workflows: ["auth_flow"] }] }, withStream, at)
  expect(Result.isFailure(badWf) && badWf.failure[0]?.message).toContain("first_tool applies only to streaming steps")

  expect(parseStopWhen("first_text_p95>1s,first_tool_p99>3s")).toEqual(
    Result.succeed({
      kind: "conditions",
      condition: {
        bounds: [
          { metric: "first_text", percentile: 95, maxMs: 1000 },
          { metric: "first_tool", percentile: 99, maxMs: 3000 },
        ],
      },
    }),
  )
  expect(Result.isFailure(parseStopWhen("first_text_p95<1s"))).toBe(true)
})

test("load-websocket, A timeout in minutes: длительность сессии — ms, s и m до 60 мин, вне пределов — отказ", () => {
  expect(parseSessionDurationMs("20m")).toBe(1_200_000)
  expect(parseSessionDurationMs("1.5s")).toBe(1500)
  expect(parseSessionDurationMs("250ms")).toBe(250)
  expect(parseSessionDurationMs(30_000)).toBe(30_000)
  expect(parseSessionDurationMs("60m")).toBe(3_600_000)
  // 90 минут и мусор — не молчаливые 10 s, а отказ check.
  expect(parseSessionDurationMs("90m")).toBeUndefined()
  expect(parseSessionDurationMs("20 minutes")).toBeUndefined()
  expect(parseSessionDurationMs("0s")).toBeUndefined()
  expect(parseSessionDurationMs("11m", 600_000)).toBeUndefined()
})

test("--slo and --stop-when take the same limits, written as a goal and as a breach", () => {
  const expected = [
    { metric: "latency", stat: "p99.9", op: "lt", value: 3000 },
    { metric: "errors", stat: "count", op: "le", value: 10 },
    { metric: "requests", stat: "rate", op: "ge", value: 1000 },
  ] as const
  const slo = parseSlo("p99.9<3s,errors_count<=10,requests_rate>=1000/s")
  const stop = parseStopWhen("p99.9>=3s,errors_count>10,requests_rate<1000/s")
  expect(Result.getOrThrow(slo).limits).toEqual(expected)
  expect(Result.getOrThrow(stop)).toMatchObject({ condition: { limits: expected } })
  for (const sign of ["<", ">"] as const)
    expect(expected.map((limit) => flagLimit(limitFlag(limit, sign)!, sign))).toEqual([...expected])
  // A name of a group keeps its case and its comma.
  const passes = [
    { metric: "group_duration", stat: "p95", op: "le", value: 3000, groups: ["Buy, now"] },
    { metric: "group_duration", stat: "p95", op: "le", value: 800, groups: ["Buy, now/pay"] },
  ] as const
  expect(
    Result.getOrThrow(parseSlo("group_duration_p95[Buy, now]<=3s,GROUP_DURATION_P95[Buy, now/pay]<=800ms")).limits,
  ).toEqual(passes)
  for (const sign of ["<", ">"] as const)
    expect(passes.map((limit) => flagLimit(limitFlag(limit, sign)!, sign))).toEqual([...passes])
  expect(Result.isFailure(parseSlo("group_duration_p95<3s"))).toBe(true)
  expect(Result.isFailure(parseSlo("errors_count<=1.5"))).toBe(true)
  expect(Result.isFailure(parseSlo("avg<300"))).toBe(true)
  expect(Result.isFailure(parseSlo("avg<300ms,avg<400ms"))).toBe(true)
})
