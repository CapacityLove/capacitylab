// compare.ts ИМЯ ЖУРНАЛ_ПРОГРАММЫ ЖУРНАЛ_ДВИЖКА [--any-order [ВЫКЛЮЧЕНО]]: те же запросы в том же порядке;
// запросов программы может быть больше ровно на число шагов, которые импорт выключил и назвал в отчёте. Случайное и строка
// таблицы (их программы выбирают сами) заменяются словом.
const [name, left, right, order, off = "0"] = process.argv.slice(2)
type Entry = Readonly<{ method: string; url: string; status: number; headers: Record<string, string>; body: string }>
const HEADERS = ["x-client", "x-shop-key", "x-who", "x-region", "x-global", "x-collection", "x-nested", "x-signature"]
const pairs = (list: URLSearchParams) =>
  [...list]
    .map((pair) => pair.join("="))
    .sort()
    .join("&")
const bodyOf = ({ headers, body }: Entry): string => {
  const type = headers["content-type"] ?? ""
  if (/urlencoded/.test(type)) return pairs(new URLSearchParams(body))
  if (/multipart/.test(type))
    return [...body.matchAll(/name="([^"]*)"[^]*?\r\n\r\n([^]*?)\r\n--/g)]
      .map((part) => `${part[1]}=${part[2]}`)
      .join("&")
  // Тело с незакрытой вставкой начинается как JSON, но им не бывает.
  try {
    return JSON.stringify(JSON.parse(body))
  } catch {
    return body
  }
}
const RANDOM: readonly (readonly [RegExp, string])[] = [
  [/[0-9a-f]{8}-[0-9a-f-]{27}/g, "UUID"],
  [/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "ISO"],
  // Случайное имя Postman: у каждой программы своё, сверяется вид.
  [/"name":"[A-Z][\w'.-]+(?: [A-Z][\w'.-]+)+"/g, '"name":"NAME"'],
  [/"at":\d{10}\b/, '"at":UNIX'],
  [/"n":\d+}/, '"n":N}'],
  [/qty=\d/, "qty=N"],
  [/(Moscow|Kazan)/, "CITY"],
  [/sku=(kettle-17|mug-3|(?= |$))/, "sku=ROW"],
  [/age=\d+&login=\w+/, "ROW"],
  [/"buyer":"\w+","age":\d+/, "ROW"],
  [/login=(?!a\b)\w+/, "login=ROW"],
  [/"(?:anna|boris|user\d+)@/, '"ROW@'],
  [/"age":\d+/, "AGE"],
]
const line = (entry: Entry): string => {
  const url = new URL(entry.url, "http://x")
  const signed = (entry.headers["authorization"] ?? "-").replace(/^Bearer tok-.*/, "bearer")
  const text = [
    entry.method,
    `${url.pathname}?${[...url.searchParams].map((pair) => pair.join("=")).join("&")}`,
    entry.status,
    signed,
    HEADERS.map((header) => entry.headers[header] ?? "").join(","),
    bodyOf(entry),
  ].join(" | ")
  return RANDOM.reduce((out, [pattern, word]) => out.replace(pattern, word), text)
}
const read = async (path: string) =>
  (await Bun.file(path).text())
    .split("\n")
    .filter(Boolean)
    .map((text) => line(JSON.parse(text) as Entry))
const [ours, theirs] = [await read(right!), await read(left!)]
const known = (list: string[]) => (order === "--any-order" ? [...list].sort() : list)
// Запросы программы, которых движок не слал: по одному на каждый выключенный шаг.
const rest = [...ours]
const missing = theirs.filter((text) => {
  const at = rest.indexOf(text)
  if (at !== -1) rest.splice(at, 1)
  return at === -1
})
const same =
  ours.length > 0 &&
  (Number(off) > 0
    ? rest.length === 0 && missing.length === Number(off)
    : JSON.stringify(known(theirs)) === JSON.stringify(known(ours)))
console.log(
  `${same ? "ok    " : "РАЗНО "} ${name}: программа ${theirs.length}, движок ${ours.length}${Number(off) > 0 ? `, выключено ${off}` : ""}`,
)
if (!same)
  console.log(
    [...theirs.map((text) => `  программа: ${text}`), ...ours.map((text) => `  движок:    ${text}`)].join("\n"),
  )
process.exit(same ? 0 : 1)
