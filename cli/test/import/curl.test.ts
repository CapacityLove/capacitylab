import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { droppedHeader } from "../../import/clean.js"
import { importResult } from "../../import/limits.js"
import { shellCommands } from "../../import/shell-words.js"
import { literalText } from "../../import/model.js"
import { codes, importText, wireOf } from "./helpers.js"

const samples = join(import.meta.dir, "samples/curl")
const files = Object.fromEntries(
  readdirSync(join(samples, "files")).map((name) => [`files/${name}`, readFileSync(join(samples, "files", name))]),
)
const curl = (text: string) => importText("curl", { "cmd.sh": text }, { neighbours: files })
const refusal = (text: string) => {
  const result = importResult(() => curl(text))
  return Result.isFailure(result) ? result.failure : undefined
}
type Wire = Readonly<{ method: string; url: string; headers: Readonly<Record<string, string>>; body: string }>
/** Что прислал настоящий curl 8 на эхо: `expected.json` снят им, а не этим кодом. */
const expected = JSON.parse(readFileSync(join(samples, "expected.json"), "utf8")) as Readonly<
  Record<string, readonly Wire[]>
>

describe("команды curl: то же, что прислал curl", () => {
  for (const [name, requests] of Object.entries(expected))
    test(name, () => {
      const { checked, document, secrets } = curl(readFileSync(join(samples, name), "utf8"))
      expect(checked.problem).toBeUndefined()
      const wire = wireOf(document, new Map([...secrets].map(([key, value]) => [key, value || "tok-123456"])))
      expect(wire).toHaveLength(requests.length)
      requests.forEach((request, index) => {
        const sent = wire[index]!
        const url = new URL(request.url, "http://x")
        const type = request.headers["content-type"] ?? ""
        const headers = Object.entries(request.headers).filter(
          ([key]) => !droppedHeader(key, false) && !["content-type", "cookie", "referer"].includes(key),
        )
        const cookies = (request.headers["cookie"] ?? "").split("; ").filter(Boolean)
        expect(sent.method).toBe(request.method)
        expect(sent.path).toBe(decodeURI(url.pathname))
        expect(sent.query).toEqual([...url.searchParams])
        expect(sent.headers).toEqual(Object.fromEntries(headers))
        expect(sent.cookies).toEqual(Object.fromEntries(cookies.map((pair) => pair.split("=") as [string, string])))
        if (type.startsWith("multipart/")) return
        expect(sent.type.split(";")[0]).toBe(type.split(";")[0]!)
        const pairs = /urlencoded/u.test(type) && Array.isArray(sent.body)
        // curl пишет пробел плюсом, файл — `%20`: в форме это одно и то же.
        const body =
          typeof sent.body === "string" && /urlencoded/u.test(type) ? sent.body.replaceAll("%20", "+") : sent.body
        expect(body).toEqual(
          /json/u.test(type) ? JSON.parse(request.body) : pairs ? [...new URLSearchParams(request.body)] : request.body,
        )
      })
    })

  test("логин в адресе делится до декодирования, испорченный процент не роняет импорт", () => {
    const authorization = (command: string) => {
      const { document, secrets } = curl(command)
      return wireOf(document, new Map(secrets))[0]!.headers["authorization"]
    }
    const basic = (pair: string) => `Basic ${Buffer.from(pair).toString("base64")}`
    expect(authorization("curl http://a%3Ab:pass-1@shop.example.com/")).toBe(basic("a:b:pass-1"))
    expect(authorization("curl http://100%:pass-1@shop.example.com/")).toBe(basic("100%:pass-1"))
  })

  test("вид cmd читается как bash", () => {
    const { document, checked } = curl(readFileSync(join(samples, "03-chrome-cmd.cmd"), "utf8"))
    expect(checked.problem).toBeUndefined()
    expect(wireOf(document, new Map())[0]).toMatchObject({
      method: "POST",
      path: "/api/cart/items",
      query: [
        ["lang", "ru"],
        ["page", "2"],
      ],
      body: { sku: "kettle-17", qty: 2, path: "C:\\tmp" },
    })
  })

  test("двоичное тело — файл в data/", () => {
    const {
      files: written,
      checked,
      document,
      items,
    } = curl("curl https://shop.example.com/a -H 'content-type: image/png' --data-binary @files/dot.png")
    expect(checked.problem).toBeUndefined()
    expect(codes(items)).not.toContain("lost/body_too_large")
    expect(Buffer.from(written["data/dot.png"] as Uint8Array)).toEqual(files["files/dot.png"]!)
    expect(JSON.stringify(document)).toContain('"payload":{"file":"dot"}')
  })

  test("форма с файлом: байты в data/, облачный движок такого шага не берёт", () => {
    const { files: written, items, checked } = curl(readFileSync(join(samples, "18-multipart.sh"), "utf8"))
    expect(checked.problem).toBeUndefined()
    expect(checked.cloud).toContain("http.multipart-files")
    expect(Buffer.from(written["data/kettle.png"] as Uint8Array)).toEqual(files["files/dot.png"]!)
    expect(codes(items)).not.toContain("lost/multipart_files")
  })
})

describe("оболочка не исполняется", () => {
  test("отказы", () => {
    const refused = [
      "curl https://x/$(id)",
      "curl https://x/`id`",
      "curl https://x/ | jq .",
      "curl https://x/ > out.txt",
      "curl https://x/; id",
      "echo hi",
      'curl "https://x/',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: раскрытие оболочки
      "curl ${A:-b}",
      "curl https://x/ & ",
      "Invoke-WebRequest -Uri https://x/",
    ]
    for (const text of refused) expect([text, refusal(text)?.code]).toEqual([text, "shell_syntax"])
    expect(refusal("curl -s")!.code).toBe("curl_no_url")
    expect(refusal("curl ftp://x/a")!.code).toBe("curl_url")
    expect(refusal("curl https://x/ \\\n  -d $(id)")!.message).toContain("cmd.sh:2:6")
  })
  test("cmd: `&` разделяет команды, прочие знаки оболочки — отказ", () => {
    const text =
      'curl ^"https://x.example/a?p=1^&q=2^" ^\r\n  -H ^"A: b^" &\r\ncurl ^"https://x.example/b^" && curl ^"https://x.example/c^"\r\n'
    expect(shellCommands(text, "a").map(({ words }) => words.map((word) => literalText(word)))).toEqual([
      ["curl", "https://x.example/a?p=1&q=2", "-H", "A: b"],
      ["curl", "https://x.example/b"],
      ["curl", "https://x.example/c"],
    ])
    for (const tail of ["| jq .", "> out.txt"])
      expect(refusal(`curl ^"https://x.example/a^" ${tail}`)?.code).toBe("shell_syntax")
  })
  test("кавычки bash", () => {
    const [command] = shellCommands(`curl 'a b'"c d"e\\ f $'\\u0021\\ud83d\\ude00' "\\$x\\n" # конец`, "a")
    expect(command!.words.map((word) => literalText(word))).toEqual(["curl", "a bc de f", "!😀", "$x\\n"])
  })
})

describe("флаги, которые не переносятся", () => {
  const flags = (text: string) => curl(`curl https://shop.example.com/ ${text}`)
  const item = (text: string, code: string) => flags(text).items.find((found) => found.code === code)
  test("называются со своим id", () => {
    expect(item("--resolve '*:443:1.2.3.4'", "host_aliases")!.needs).toBe("tls-net.host-aliases")
    expect(item("--cacert ca.pem", "custom_ca")!.needs).toBe("tls-net.custom-ca")
    expect(item("--cert me.pem", "mtls")!.needs).toBe("tls-net.mtls")
    expect(item("-x http://proxy:3128", "http_proxy")!.needs).toBe("tls-net.http-proxy")
    expect(item("--interface eth1", "ip_family")!.needs).toBe("tls-net.ip-family")
    expect(item("-L", "redirects")).toBeUndefined()
    expect(item("--connect-timeout 3", "timeouts")!.needs).toBe("robustness.timeouts")
    expect(item("-k", "tls_verify_flag")!.level).toBe("changed")
    expect(item("--retry 3", "curl_flag")!.element).toBe("--retry")
    expect(item("--brand-new value", "curl_flag")!.element).toBe("--brand-new")
    expect(item("-d @../../outside.txt", "file_missing")!.element).toBe("outside.txt")
  })
  test("вывод и ход молчат", () => {
    const { items } = flags("-sSvi --compressed -o out.html -w '%{http_code}'")
    expect(codes(items)).toEqual(["changed/load_missing", "changed/status_assumed"])
  })
  test("набор в адресе", () => {
    const { items, checked } = curl("curl 'https://shop.example.com/p/[1-10]'")
    expect(checked.allDisabled).toBe(true)
    expect(codes(items)).toContain("lost/curl_glob")
  })
})
