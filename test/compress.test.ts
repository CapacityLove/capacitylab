import { describe, expect, it } from "vitest"
import { compressedHtml, encodingOf } from "../src/compress"

const page = (headers: Record<string, string> = {}) =>
  new Response("<!doctype html><p>hi</p>", {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, no-transform",
      vary: "cookie",
      ...headers,
    },
  })
const req = (accept?: string) =>
  new Request(
    "https://api.capacitylab.dev/account/plans",
    accept === undefined ? {} : { headers: { "accept-encoding": accept } },
  )

describe("encodingOf", () => {
  it("предпочитает br, иначе gzip, q=0 не считается", () => {
    expect(encodingOf("gzip, deflate, br, zstd")).toBe("br")
    expect(encodingOf("gzip")).toBe("gzip")
    expect(encodingOf("br;q=0, gzip;q=0.5")).toBe("gzip")
    expect(encodingOf("identity")).toBeNull()
    expect(encodingOf("")).toBeNull()
  })
})

describe("compressedHtml", () => {
  it("HTML: ставит content-encoding и vary, no-transform остаётся", async () => {
    const out = compressedHtml(req("gzip, br"), page())
    expect(out.headers.get("content-encoding")).toBe("br")
    expect(out.headers.get("vary")).toBe("cookie, accept-encoding")
    expect(out.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(out.status).toBe(200)
  })

  it("не трогает JSON, ответы без тела, уже сжатые и клиента без сжатия", () => {
    const json = new Response("{}", { headers: { "content-type": "application/json" } })
    expect(compressedHtml(req("br"), json)).toBe(json)
    const redirect = new Response(null, { status: 303, headers: { location: "/account" } })
    expect(compressedHtml(req("br"), redirect)).toBe(redirect)
    const encoded = page({ "content-encoding": "gzip" })
    expect(compressedHtml(req("br"), encoded)).toBe(encoded)
    const plain = page()
    expect(compressedHtml(req(), plain)).toBe(plain)
  })

  it("HTML со своим cache-control получает no-transform: иначе Cloudflare вставляет маячок", () => {
    const etagPage = page({ "cache-control": "private, no-cache" })
    const out = compressedHtml(req(), etagPage)
    expect(out.headers.get("cache-control")).toBe("private, no-cache, no-transform")
    expect(out.headers.get("content-encoding")).toBeNull()
    const notModified = new Response(null, {
      status: 304,
      headers: { "content-type": "text/html", "cache-control": "private, no-cache" },
    })
    expect(compressedHtml(req("br"), notModified).headers.get("cache-control")).toBe("private, no-cache, no-transform")
  })
})
