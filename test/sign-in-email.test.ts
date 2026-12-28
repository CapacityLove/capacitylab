import { describe, expect, it } from "vitest"
import { signInEmailOf } from "../src/sign-in/email"

describe("почта входа", () => {
  it.each([
    [" A@Example.com ", "a@example.com"],
    ["first.last+tag@sub.example.co", "first.last+tag@sub.example.co"],
  ])("%j → %s", (raw, email) => expect(signInEmailOf(raw)).toBe(email))

  it.each([
    "a@x.com,b@evil.com",
    "a@x.com\nbcc: b@evil.com",
    "Name <a@x.com>",
    "a b@x.com",
    "a@localhost",
    "ä@x.com",
    "a@xn--.com ,",
    "a..b@x.com",
    "@x.com",
    "",
    `${"a".repeat(250)}@x.com`,
  ])("%j — не один адрес", (raw) => {
    expect(signInEmailOf(raw)).toBeUndefined()
  })
})
