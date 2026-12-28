// node echo.mjs ПОРТ ЖУРНАЛ [ответы.json: {"GET /path": {status, headers, body}}] — пишет сырые запросы строками JSON
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto"
const [port, log, answers] = process.argv.slice(2); const known = answers ? JSON.parse(fs.readFileSync(answers)) : {}
fs.writeFileSync(log, "")
http.createServer((req, res) => { const parts = []; req.on("data", (c) => parts.push(c)); req.on("end", () => {
  // Граница формы, порядок и регистр заголовков части у каждого клиента свои: форма с файлом пишется по частям.
  const edge = /boundary="?([^";]+)/.exec(req.headers["content-type"] ?? "")?.[1]; const body = Buffer.concat(parts)
  const hash = (bytes) => "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex")
  const isText = (bytes) => bytes.equals(Buffer.from(bytes.toString()))
  const pieces = () => body.toString("latin1").split(`--${edge}`).slice(1, -1).map((piece) => {
    const at = piece.indexOf("\r\n\r\n"); const content = Buffer.from(piece.slice(at + 4, -2), "latin1")
    const head = Buffer.from(piece.slice(2, at), "latin1").toString().split("\r\n").map((line) => line.replace(/^[^:]+/, (name) => name.toLowerCase())).sort()
    return [...head, isText(content) ? content.toString() : hash(content)].join("\n") }).join("\n--\n")
  const written = isText(body) ? body.toString() : edge ? pieces() : hash(body)
  fs.appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: written }) + "\n")
  const a = known[`${req.method} ${req.url.split("?")[0]}`] ?? known["*"] ?? { status: 200, body: { ok: true, id: "1" } }
  const text = typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? null)
  res.writeHead(a.status ?? 200, { "content-type": typeof a.body === "string" ? "text/html" : "application/json", ...a.headers }); res.end(req.method === "HEAD" ? undefined : text)
}) }).listen(Number(port), "127.0.0.1")
