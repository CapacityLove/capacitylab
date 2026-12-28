// сравнивает два журнала эха: метод, путь, пары запроса, тело (JSON — структурой, формы — парами), заголовки без списка очистки
import { readFileSync } from "node:fs"
import { droppedHeader } from "../../cli/import/clean.js"
const [name, left, right] = process.argv.slice(2)
const read = (path: string) =>
  readFileSync(path!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
const norm = (r: any) => {
  const url = new URL(r.url, "http://x")
  const type = r.headers["content-type"] ?? ""
  const headers = Object.fromEntries(
    Object.entries(r.headers)
      .filter(([k]) => !droppedHeader(k, false) && k !== "content-type" && k !== "referer" && k !== "cookie")
      // эталон ходит на стенд, а Origin импорта — из исходника: сравнивается только его наличие
      .map(([k, v]) => [k, k === "origin" ? "ORIGIN" : v])
      .sort(),
  )
  const boundary = /boundary=(.*)$/.exec(type)?.[1]
  let body = r.body
  try {
    body = /json/.test(type)
      ? JSON.parse(r.body)
      : /urlencoded/.test(type)
        ? [...new URLSearchParams(r.body)]
        : boundary
          ? r.body.replaceAll(boundary, "B").replace(/^content-[a-z-]+/gim, (s: string) => s.toLowerCase())
          : r.body
  } catch {}
  return {
    method: r.method,
    path: decodeURI(url.pathname),
    query: [...url.searchParams],
    cookie: (r.headers.cookie ?? "").split("; ").sort(),
    headers,
    type: type.split(";")[0],
    body,
  }
}
const a = read(left!).map(norm),
  b = read(right!).map(norm)
const same = JSON.stringify(a) === JSON.stringify(b)
console.log(
  same ? `ok   ${name} (${a.length})` : `РАЗНО ${name}\n  эталон ${JSON.stringify(a)}\n  движок ${JSON.stringify(b)}`,
)
process.exit(same ? 0 : 1)
