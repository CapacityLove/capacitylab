// Язык `$fn`: тот же корпус, что у движка (testdata/golden/fn-expressions.json, fn-text.json), и места, где вызов допустим.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { hasCall, insertionsOf, parseCall } from "../../shared/program/functions.js"
import { parseStepValue } from "../../shared/program/business-expressions.js"
import { parseWorkflowConditionTokens } from "../../shared/program/workflow-conditions.js"
import corpus from "./fixtures/fn-expressions.json" with { type: "json" }
import textCorpus from "./fixtures/fn-text.json" with { type: "json" }

type Case = Readonly<{ text: string; refused?: true | string }>

test("check accepts what the engine computes and refuses what it refuses", () => {
  for (const { text, refused } of [...corpus.cases, ...textCorpus.cases] as readonly Case[]) {
    const parsed = parseStepValue(text)
    if (Result.isSuccess(parsed) === (refused === undefined)) {
      if (typeof refused === "string" && Result.isFailure(parsed)) expect(parsed.failure).toContain(refused)
      continue
    }
    throw new Error(`${text}: ${Result.isSuccess(parsed) ? "accepted" : parsed.failure}`)
  }
})

test("an insertion ends at the brace outside the strings of its call", () => {
  const text = "{$inputs.a} {$fn.if($inputs.a == '}', 'x', 'y')}!"
  expect(insertionsOf(text).map(({ expression }) => expression)).toEqual([
    "$inputs.a",
    "$fn.if($inputs.a == '}', 'x', 'y')",
  ])
  expect(hasCall("$5 * 2")).toBe(false)
  expect(Result.getOrThrow(parseCall("$fn.base64($inputs.user#/login)")).references).toEqual(["$inputs.user#/login"])
})

test("a condition takes a call as one value", () => {
  const tokens = Result.getOrThrow(
    parseWorkflowConditionTokens("$fn.number($response.body#/n) > 3 && $statusCode == 200"),
  )
  expect(tokens[0]).toEqual({ kind: "reference", expression: "$fn.number($response.body#/n)" })
})
