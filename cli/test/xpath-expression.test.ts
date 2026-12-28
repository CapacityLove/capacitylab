// XPath над деревом: тот же разбор, что в движке (xpath_tests.blood), и поля селектора.
import { expect, test } from "bun:test"
import { jsonSelectorIssues } from "../../shared/program/json-selection.js"
import { xpathExpressionIssues } from "../../shared/program/xpath-expression.js"
import golden from "./xpath-expressions.json"

test("every expression the engine is checked with is accepted", () => {
  for (const selector of golden.accepted)
    expect(xpathExpressionIssues(selector, Object.keys(golden.namespaces))).toEqual([])
})

test("a refusal names the same character as the engine", () => {
  for (const { selector, at } of golden.refused)
    expect([selector, xpathExpressionIssues(selector, ["o"])[0]]).toEqual([
      selector,
      expect.stringMatching(new RegExp(`^XPath selector, character ${at}: `, "u")),
    ])
  expect(xpathExpressionIssues(`${"(".repeat(17)}a`, [])[0]).toContain("nested too deep")
})

test("namespaces, take and parse belong to an XPath selector", () => {
  const xpath = { context: "$response.body", type: "xpath", selector: "//o:a" }
  const namespaces = { o: "urn:o" }
  expect(jsonSelectorIssues({ ...xpath, namespaces, take: "xml", parse: "xml" })).toEqual([])
  expect(jsonSelectorIssues(xpath)[0]).toContain("the prefix o is not in namespaces")
  expect(jsonSelectorIssues({ ...xpath, namespaces, take: "html" })).toEqual(["take is text, xml or attribute:<name>"])
  expect(jsonSelectorIssues({ ...xpath, namespaces, parse: "json" })).toEqual(["parse is html or xml"])
  expect(jsonSelectorIssues({ ...xpath, namespaces, parse: "html" })[0]).toContain("belong to XML")
  expect(jsonSelectorIssues({ ...xpath, type: "css", selector: "a", namespaces })).toEqual([
    "Unknown JSON Selector Object field",
  ])
})
