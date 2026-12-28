import { expect, test } from "bun:test"
import { jsonSelectorIssues, selectJson, xpathSelectorIssues } from "../../shared/program/json-selection.js"
import { secretBodyTarget } from "../contracts/business-operations.js"
import { importArazzo } from "../arazzo/arazzo-import.js"
import { Result } from "effect"

const xpath = (selector: string, context = "$response.body") => ({ context, selector, type: "xpath" as const })

test("the CSRF selectors of the usual frameworks are in the subset", () => {
  for (const selector of [
    "//input[@name='csrfmiddlewaretoken']/@value", // Django
    "//input[@name='_token']/@value", // Laravel
    "//input[@name='authenticity_token']/@value", // Rails
    "//input[@name='_csrf']/@value", // Spring Security
    '//meta[@name="csrf-token"]/@content',
    "//input[@type='hidden'][@name='_csrf']/@value",
  ])
    expect(xpathSelectorIssues(selector)).toEqual([])
  for (const version of ["xpath-31", "xpath-30", "xpath-20", "xpath-10"])
    expect(
      jsonSelectorIssues({ ...xpath("//input[@name='_token']/@value"), type: { type: "xpath", version } }),
    ).toEqual([])
})

test("expressions outside the subset are refused with the accepted form", () => {
  for (const selector of [
    "//input[contains(@name,'csrf')]/@value",
    "//input[@name = '_token']/@value",
    "//input/@value",
    "//input[@name='_token']",
    "/html/body//input[@name='_token']/@value",
    "//input[@name='_token']/text()",
    "//input[@a='1'][@b='2'][@c='3'][@d='4'][@e='5']/@value",
    "//input[@name='it''s']/@value",
    `//input[@name='${"x".repeat(257)}']/@value`,
    "",
  ])
    expect(xpathSelectorIssues(selector)[0]).toContain("//<tag>[@<attr>='<value>']/@<attr>")
})

test("an XPath selector reads any text; unknown versions are refused", () => {
  expect(jsonSelectorIssues(xpath("//input[@name='_token']/@value", "$steps.login.outputs.page"))).toEqual([])
  expect(
    jsonSelectorIssues({ ...xpath("//input[@name='_token']/@value"), type: { type: "xpath", version: "xpath-40" } })[0],
  ).toContain("Unsupported")
})

test("the value is the attribute of the first matching element; none or empty is absent", () => {
  const token = xpath("//input[@name='_token']/@value")
  expect(selectJson(token, '<input name="_token" value="abc"><input name="_token" value="def">')).toBe("abc")
  expect(selectJson(token, "<form></form>")).toBeUndefined()
  expect(selectJson(token, '<input name="_token" value="">')).toBeUndefined()
  expect(selectJson(token, '<input name="_token"><input name="_token" value="late">')).toBe("late")
  expect(selectJson(token, '<input name="_Token" value="x">')).toBeUndefined()
  expect(() => selectJson(token, { not: "text" })).toThrow()
  // HTML reads names in any case, values quoted, single-quoted or bare, and entities.
  expect(selectJson(token, "<INPUT TYPE=hidden NAME=_token VALUE=a1b2>")).toBe("a1b2")
  expect(selectJson(token, "<input name='_token' value='q&amp;r&#61;&#x3D;'>")).toBe("q&r==")
  expect(selectJson(token, '<input\n  type="hidden"\n  name="_token"\n  value="multi"\n/>')).toBe("multi")
  expect(selectJson(token, '<input name="_token" name="other" value="first-wins">')).toBe("first-wins")
  const meta = xpath('//meta[@name="csrf-token"]/@content')
  expect(selectJson(meta, '<head><meta charset="utf-8"><meta name="csrf-token" content="m-1"></head>')).toBe("m-1")
  const both = xpath("//input[@type='hidden'][@name='_csrf']/@value")
  expect(selectJson(both, '<input name="_csrf" value="no"><input type="hidden" name="_csrf" value="yes">')).toBe("yes")
})

test("markup in a comment, a script or a textarea is not an element", () => {
  const token = xpath("//input[@name='_token']/@value")
  expect(selectJson(token, '<!-- <input name="_token" value="c"> --><input name="_token" value="real">')).toBe("real")
  expect(
    selectJson(
      token,
      '<script>var t = \'<input name="_token" value="s">\';</script><input name="_token" value="real">',
    ),
  ).toBe("real")
  expect(
    selectJson(token, '<SCRIPT>"</scripty><input name=_token value=s>"</SCRIPT ><input name="_token" value="real">'),
  ).toBe("real")
  expect(
    selectJson(token, '<textarea><input name="_token" value="t"></textarea><input name="_token" value="real">'),
  ).toBe("real")
  expect(selectJson(token, '<!DOCTYPE html><?xml version="1.0"?></div><input name="_token" value="real">')).toBe("real")
  expect(
    selectJson(token, '<noscript><input name="_token" value="n"></noscript><input name="_token" value="real">'),
  ).toBe("real")
  expect(selectJson(token, '<!--><input name="_token" value="real">')).toBe("real")
  expect(selectJson(token, '<!---><input name="_token" value="real">')).toBe("real")
  expect(selectJson(token, '<plaintext><input name="_token" value="p">')).toBeUndefined()
  // Unterminated markup ends the search without a value.
  expect(selectJson(token, '<input name="_token" value="open')).toBeUndefined()
  expect(selectJson(token, '<script><input name="_token" value="s">')).toBeUndefined()
})

test("check refuses a regex selector RE2 cannot read, at its pattern", () => {
  const imported = importArazzo({
    arazzo: "1.1.0",
    "x-capacitylab-load": {},
    workflows: [
      { steps: [{ outputs: { csrf: { context: "$response.body", selector: "v=(?=[a-z]+)!", type: "regex" } } }] },
    ],
  })
  if (Result.isSuccess(imported)) throw new Error("a regex selector imported")
  const issues = "issues" in imported.failure ? imported.failure.issues : []
  expect(issues).toHaveLength(1)
  expect(issues[0]!.pointer).toBe("/workflows/0/steps/0/outputs/csrf/selector")
  expect(issues[0]!.message).toContain("lookahead")
})

test("a body secret fills any JSON string or a form field's text value, never a file", () => {
  expect(secretBodyTarget("json", "/password")).toBe(true)
  expect(secretBodyTarget("urlencoded", "/2/value")).toBe(true)
  expect(secretBodyTarget("multipart", "/0/value")).toBe(true)
  expect(secretBodyTarget("multipart", "/0/file")).toBe(false)
  expect(secretBodyTarget("urlencoded", "/2/name")).toBe(false)
  expect(secretBodyTarget("text", "")).toBe(false)
})
