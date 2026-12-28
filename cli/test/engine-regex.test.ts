import { describe, expect, test } from "bun:test"
import {
  isIRegexp,
  jsonPathRegexLiterals,
  jsonPathRegexRefusal,
  re2Refusal,
} from "../../shared/program/engine-regex.js"

describe("regex syntax of the generator engine", () => {
  test("I-Regexp (RFC 9485) as the engine translates it", () => {
    for (const pattern of [
      "shoe-[0-9]{1,3}",
      "a|b",
      "(ab)*c",
      "[^a-z]",
      "\\p{Lu}+",
      "[\\p{L}-]",
      "^x$",
      ".",
      "[a-]",
      "x{1000}",
    ])
      expect(isIRegexp(pattern)).toBe(true)
    for (const pattern of [
      "(?=a)b",
      "(a)\\1",
      "\\d+",
      "\\w",
      "a+?",
      "a**",
      "[]",
      "[^]",
      "[a-b-c]",
      "\\p{Letter}",
      "[\\p{Cn}]",
      "\\u0041",
      "x{1001}",
      "x{3,2}",
      "(a",
      "a)",
      "[[a]]",
      "\uD800",
    ])
      expect(isIRegexp(pattern)).toBe(false)
  })

  test("RE2 refuses what Go regexp refuses (checked against Go 1.27)", () => {
    for (const pattern of [
      "a(?=b)",
      "a(?!b)",
      "(?<=a)b",
      "(?<!a)b",
      "(a)\\1",
      "(?<n>a)\\k<n>",
      "\\cA",
      "\\u0041",
      "\\u{41}",
      "\\p{Alphabetic}",
      "\\p{White_Space}",
      "\\p{Script=Greek}",
      "\\p{Emoji}",
      "[\\b]",
      "[]",
      "[^]",
      "a{1001}",
      "(?<$n>a)",
      "(?<ä>a)",
      "(?i-:a)",
      "[[:foo:][0]",
    ])
      expect(re2Refusal(pattern)).toBeString()
    for (const pattern of [
      "\\p{L}",
      "\\p{Letter}",
      "\\p{Lowercase_Letter}",
      "\\p{LC}",
      "\\p{Cn}",
      "\\p{Any}",
      "\\p{ASCII}",
      "\\p{Assigned}",
      "\\p{digit}",
      "\\p{punct}",
      "\\p{Combining_Mark}",
      "\\p{cntrl}",
      "a{1000}",
      "(?<n>a)",
      "\\0",
      "\\/",
      "[\\-]",
      "\\v",
      "\\x41",
      "\\x{1F600}",
      "[\\x{41}-\\x{5A}]",
      "\\\\x{4}",
      "\\d\\w\\s\\b\\B",
      "^[A-Za-z0-9._%+-]+@[a-z]+$",
      "[(?=]",
      "[[:]",
      "(?i:abc)",
    ])
      expect(re2Refusal(pattern)).toBeUndefined()
    expect(re2Refusal("(")).toContain("JavaScript with the u flag")
  })

  test("reversed class ranges compare code points, as RE2 does", () => {
    for (const pattern of ["[a-z]", "[\\t-\\n]", "[a-a]", "[\\(-\\[]", "[α-ω]", "[😀-😂]"])
      expect(isIRegexp(pattern)).toBe(true)
    for (const pattern of ["[z-a]", "[\\n-\\t]", "[\\[-\\(]", "[ω-α]", "[😂-😀]", "x[b-a]y"])
      expect(isIRegexp(pattern)).toBe(false)
  })

  test("nested repeat counts multiply to at most 1000 (Go repeatIsValid, checked against Go 1.27.2)", () => {
    const refused = ["(a{100}){11}", "(?:a{1000}){2}", "((a{10}){10}){11}", "(a{2}|b{600}){2}", "((a{2000}))"]
    const accepted = [
      "(a{100}){10}",
      "((a{10}){10}){10}",
      "a{1000}b{1000}",
      "(?:a*){1000}",
      "(a{500}){0}",
      "(a{999}){1}",
      "([{]{2}){500}",
    ]
    for (const pattern of refused) expect(re2Refusal(pattern)).toBeString()
    for (const pattern of accepted) expect(re2Refusal(pattern)).toBeUndefined()
    // The same rule after the engine translates I-Regexp to RE2.
    expect(isIRegexp("(a{100}){11}")).toBe(false)
    expect(isIRegexp("(a{2}|b{600}){2}")).toBe(false)
    expect(isIRegexp("(a{100}){10}")).toBe(true)
    expect(isIRegexp("([{]{2}){500}")).toBe(true)
  })

  test("finds literal match()/search() patterns in a JSONPath query", () => {
    expect(jsonPathRegexLiterals("$[?match(@.a, 'x\\\\d') && search(@['match(', \"q\"], \"y\")]")).toEqual([
      "x\\d",
      "y",
    ])
    expect(jsonPathRegexLiterals("$[?match(@.a, @.b)]")).toEqual([])
    expect(jsonPathRegexLiterals("$['match(@, \\'z\\')']")).toEqual([])
    expect(jsonPathRegexLiterals("$[?match(value(@..a), '\\u0041')]")).toEqual(["A"])
    expect(jsonPathRegexRefusal("$[?match(@.a, '(?=a)')]")).toContain('"(?=a)"')
    expect(jsonPathRegexRefusal("$[?search(@.a, 'ab+')]")).toBeUndefined()
  })
})
