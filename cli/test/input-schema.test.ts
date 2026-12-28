// Схема входов workflow: check принимает ровно то, что исполняет движок (#750). Корпус общий с
// generator/engine/internal/workflow/schema_test.go.
import { describe, expect, test } from "bun:test"
import {
  inputSchemaConstraints,
  workflowInputSchemaHasConstraints,
  workflowInputSchemaIssues,
} from "../contracts/workflow-input-schema.js"
import corpus from "../../generator/engine/testdata/golden/input-schema.json"

const rootOf = (schema: unknown, defs?: unknown) => ({
  type: "object",
  ...(defs === undefined ? {} : { $defs: defs }),
  properties: { v: schema },
})

describe("workflow input schema", () => {
  test("accepts every schema of the corpus, which refuses a value by each keyword", () => {
    for (const { schema, defs } of corpus.checked) expect(workflowInputSchemaIssues(rootOf(schema, defs))).toEqual([])
    expect([...new Set(corpus.checked.map((c) => c.keyword))].sort()).toEqual([...inputSchemaConstraints].sort())
  })

  test("refuses at its place what the generator does not check", () => {
    for (const { schema, at } of corpus.refused)
      expect(workflowInputSchemaIssues(rootOf(schema)).map((issue) => issue.pointer)).toContain(`/properties/v${at}`)
  })

  test("annotations describe a value and do not make the workflow structured", () => {
    const annotated = { ...rootOf({ type: "string", ...corpus.annotations }), title: "Inputs" }
    expect(workflowInputSchemaIssues(annotated)).toEqual([])
    expect(workflowInputSchemaHasConstraints(annotated)).toBe(false)
    for (const { schema } of corpus.checked)
      if (!("type" in schema)) expect(workflowInputSchemaHasConstraints(rootOf(schema))).toBe(true)
  })

  test("the root takes an object; a reference must reach an input value", () => {
    expect(workflowInputSchemaIssues(true)).toHaveLength(1)
    expect(workflowInputSchemaIssues({ type: "string" })).toEqual([
      { pointer: "/type", message: "Workflow arguments require an object-compatible schema" },
    ])
    const loop = { $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } }, $ref: "#/$defs/a" }
    expect(workflowInputSchemaIssues(loop).map((issue) => issue.message)).toContain(
      "Schema reference cycle does not descend into an input value",
    )
    let deep: Record<string, unknown> = {}
    for (let i = 0; i < 40; i++) deep = { items: deep }
    expect(workflowInputSchemaIssues(rootOf(deep))).toEqual([])
  })
})
