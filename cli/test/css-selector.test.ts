// CSS-селектор: тот же разбор, что в движке (css_tests.blood), и требование плана.
import { expect, test } from "bun:test"
import { cssSelectorIssues } from "../../shared/program/css-selector.js"
import { jsonSelectorIssues } from "../../shared/program/json-selection.js"
import golden from "./css-selectors.json"

test("every selector the engine is checked with is accepted", () => {
  for (const selector of golden.accepted) expect(cssSelectorIssues(selector)).toEqual([])
})

test("a refusal names the same character as the engine", () => {
  for (const { selector, at } of golden.refused)
    expect([selector, cssSelectorIssues(selector)[0]]).toEqual([
      selector,
      expect.stringMatching(new RegExp(`^CSS selector, character ${at}: `, "u")),
    ])
  expect(cssSelectorIssues("a".repeat(1025))[0]).toContain("at most 1024 characters")
})

test("take belongs to a CSS selector", () => {
  const css = { context: "$response.body", type: "css", selector: "a" }
  for (const take of ["text", "html", "value", "attribute:href"])
    expect(jsonSelectorIssues({ ...css, take })).toEqual([])
  expect(jsonSelectorIssues({ ...css, take: "attribute:" })).toEqual(["take is text, html, value or attribute:<name>"])
  expect(jsonSelectorIssues({ ...css, type: "regex", take: "text" })).toEqual(["Unknown JSON Selector Object field"])
})
