import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { parseSlo } from "../search.js"

function withFolder(arazzoYaml: string, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "caplab-two-channel-"))
  try {
    writeFileSync(
      join(dir, "README.md"),
      `---
capacitylab: load-folder/1
application: mcp-demo
arazzo: scenario.arazzo.yaml
openapi: { kind: none }
data: {}
secrets: []
---
Demo
`,
    )
    writeFileSync(join(dir, "scenario.arazzo.yaml"), arazzoYaml)
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function baseDoc(streamBlock: string, extraWorkflows = "", stopBlock = "", method = "get"): string {
  return `arazzo: 1.1.0
info:
  title: Two-channel SSE
  version: "1.0.0"
sourceDescriptions:
  - name: api
    url: https://mcp.example.com
    type: openapi
workflows:
  - workflowId: mcp_session
    summary: mcp_session
    steps:
      - stepId: mcp
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1sse/${method}"
        x-capacitylab-stream:
${streamBlock}
        successCriteria:
          - condition: "$statusCode == 200"
${extraWorkflows}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model:
    kind: open
    nominalRate: 5
  objective: { kind: none }
  correlation: { profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id }
  units:
    mcp_session: { one: session, many: sessions }
  mix:
    mcp_session: 1
  inputs:
    mcp_session: {}
${stopBlock}
`
}

describe("sse-two-channel: commands validation and reply_pXX scoping", () => {
  test("compiles legacy MCP two-channel SSE commands with capture, expect, send, reply, name and hold", () => {
    const yaml = baseDoc(`          format: sse
          capture:
            - when: { event: endpoint }
              set: { endpoint: "$data" }
          commands:
            - expect: { event: endpoint }
              timeout: 5s
            - send:
                method: post
                path: "$session.endpoint"
                headers:
                  x-client: mcp-bench
                body: { jsonrpc: "2.0", id: 1, method: "tools/call" }
              statuses: [200, 202]
              reply: { pointer: /id, equals: 1 }
              timeout: 15s
              name: tools_call
            - hold: 10s`)
    withFolder(yaml, (dir) => {
      const folder = readLoadFolder(dir)
      expect(Result.isSuccess(folder)).toBe(true)
      if (Result.isFailure(folder)) return
      const step = folder.success.workload.businessOperations[0]!.steps[0]!
      expect(step.stream).toBe("sse")
      const cfg = step.streamConfig as { commands?: Array<Record<string, unknown>> }
      expect(cfg.commands).toHaveLength(3)
      expect(cfg.commands![1]!["name"]).toBe("tools_call")
      expect(cfg.commands![1]!["timeoutMs"]).toBe(15_000)
      expect(cfg.commands![2]!["holdMs"]).toBe(10_000)

      const slo = Result.getOrThrow(parseSlo("reply_p95<500ms"))
      const compiled = compileExecutionSpec(folder.success, {
        target: "https://mcp.example.com",
        search: { fromRps: 5, toRps: 50, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 120 },
        slo,
      })
      expect(Result.isSuccess(compiled)).toBe(true)
    })
  })

  test("refuses the same move name in two workflows with the same stepId", () => {
    const streamBlock = `          commands:
            - send:
                path: /cmd
              reply: { pointer: /ok, equals: true }
              timeout: 5s
              name: tools_call`
    const extraWorkflow = `  - workflowId: second
    summary: second
    steps:
      - stepId: mcp
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1sse/get"
        x-capacitylab-stream:
          commands:
            - send:
                path: /cmd
              reply: { pointer: /ok, equals: true }
              timeout: 5s
              name: tools_call
        successCriteria:
          - condition: "$statusCode == 200"`
    const yaml = baseDoc(streamBlock, extraWorkflow)
      .replace("  mix:\n    mcp_session: 1", "  mix:\n    mcp_session: 1\n    second: 1")
      .replace(
        "  units:\n    mcp_session: { one: session, many: sessions }",
        "  units:\n    mcp_session: { one: session, many: sessions }\n    second: { one: session, many: sessions }",
      )
      .replace("  inputs:\n    mcp_session: {}", "  inputs:\n    mcp_session: {}\n    second: {}")
    withFolder(yaml, (dir) => {
      const res = readLoadFolder(dir)
      expect(Result.isFailure(res)).toBe(true)
      if (Result.isFailure(res)) {
        expect(JSON.stringify(res.failure)).toContain(
          'Move name \\"tools_call\\" is used in streaming steps mcp_session/mcp and second/mcp',
        )
      }
    })
  })

  test("refuses incompatible combinations: commands+hold, GET body, name without reply, sum > 600s, bad headers", () => {
    const cases: Array<[string, string, string]> = [
      [
        "commands + hold",
        `          hold: 10s
          commands:
            - hold: 5s`,
        "commands cannot be combined with top-level hold",
      ],
      [
        "send.body on get",
        `          commands:
            - send:
                method: get
                path: /ping
                body: { a: 1 }`,
        "send.body is not allowed on method: get",
      ],
      [
        "name without reply",
        `          commands:
            - send:
                path: /ping
              name: ping_move`,
        "measures a reply",
      ],
      [
        "sum of timeouts/holds > 600s",
        `          commands:
            - hold: 400s
            - hold: 250s`,
        "cannot exceed 600s",
      ],
      [
        "transport header in send.headers",
        `          commands:
            - send:
                path: /ping
                headers:
                  Host: evil.example.com`,
        "transport header",
      ],
      [
        "literal credential header in send.headers",
        `          commands:
            - send:
                path: /ping
                headers:
                  Authorization: Bearer hardcoded`,
        "looks like a credential",
      ],
    ]
    for (const [label, block, expected] of cases) {
      withFolder(baseDoc(block), (dir) => {
        const res = readLoadFolder(dir)
        expect(Result.isFailure(res), label).toBe(true)
        if (Result.isFailure(res)) {
          const text = JSON.stringify(res.failure)
          expect(text.toLowerCase(), label).toContain(expected.toLowerCase().slice(0, 12))
        }
      })
    }
  })

  test("refuses unscoped reply_pXX when document mixes WebSocket and two-channel SSE, accepts scoped operations", () => {
    const extraWf = `  - workflowId: ws_session
    summary: ws_session
    steps:
      - stepId: ws
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1ws/get"
        x-capacitylab-websocket:
          messages:
            - send: { ping: 1 }
              reply: { pointer: /pong, equals: 1 }
              timeout: 5s
        successCriteria:
          - condition: "$statusCode == 101"`
    const streamBlock = `          commands:
            - send:
                path: /cmd
              reply: { pointer: /ok, equals: true }
              timeout: 5s`

    const mixedUnscopedStop = `  mix:
    mcp_session: 1
    ws_session: 1
  units:
    mcp_session: { one: session, many: sessions }
    ws_session: { one: socket, many: sockets }
  inputs:
    mcp_session: {}
    ws_session: {}
  stop:
    when:
      - reply: { p95: 500ms }`

    const makeMixed = (stopYaml: string) => `arazzo: 1.1.0
info:
  title: Mixed WS and SSE
  version: "1.0.0"
sourceDescriptions:
  - name: api
    url: https://mcp.example.com
    type: openapi
workflows:
  - workflowId: mcp_session
    summary: mcp_session
    steps:
      - stepId: mcp
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1sse/get"
        x-capacitylab-stream:
${streamBlock}
        successCriteria:
          - condition: "$statusCode == 200"
${extraWf}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model:
    kind: open
    nominalRate: 5
  objective: { kind: none }
  correlation: { profile: capacitylab_target_telemetry, traceContext: w3c, loadRunIdHeader: x-capacitylab-load-run-id }
${stopYaml}
`

    // Unscoped stop.when reply fails check
    withFolder(makeMixed(mixedUnscopedStop), (dir) => {
      const res = readLoadFolder(dir)
      expect(Result.isFailure(res)).toBe(true)
      if (Result.isFailure(res)) {
        expect(JSON.stringify(res.failure)).toContain("scope reply_pXX with operations")
      }
    })

    // Scoped stop.when reply succeeds check
    const scopedStop = `  mix:
    mcp_session: 1
    ws_session: 1
  units:
    mcp_session: { one: session, many: sessions }
    ws_session: { one: socket, many: sockets }
  inputs:
    mcp_session: {}
    ws_session: {}
  stop:
    when:
      - reply: { p95: 500ms }
        operations: [mcp]`
    withFolder(makeMixed(scopedStop), (dir) => {
      const res = readLoadFolder(dir)
      expect(Result.isSuccess(res), Result.isFailure(res) ? JSON.stringify(res.failure) : "").toBe(true)
      if (Result.isSuccess(res)) {
        // Unscoped --slo reply_p95<500ms on mixed doc is refused at compile too!
        const slo = Result.getOrThrow(parseSlo("reply_p95<500ms"))
        const compiled = compileExecutionSpec(res.success, {
          target: "https://mcp.example.com",
          search: { fromRps: 5, toRps: 50, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 120 },
          slo,
        })
        expect(Result.isFailure(compiled)).toBe(true)
        if (Result.isFailure(compiled)) {
          expect(compiled.failure).toContain("scope reply_pXX with operations")
        }
      }
    })
  })
})
