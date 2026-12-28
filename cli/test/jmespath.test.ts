// JMESPath: места отказов — те же, что у движка (jmespath_tests.blood). Путь до плана — checks-settings.test.ts.
import { expect, test } from "bun:test"
import { jmesPathIssues } from "../../shared/program/jmespath.js"
import places from "./jmespath-places.json"

test("the CLI refuses what the engine refuses, at the same character", () => {
  for (const [expression, at] of places)
    expect([
      expression,
      Number(/^JMESPath, character (\d+): /u.exec(jmesPathIssues(String(expression))[0] ?? "")?.[1] ?? 0),
    ]).toEqual([expression, at])
})
