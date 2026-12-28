// Стенд сессий: node session.mjs ПОРТ ЖУРНАЛ — каждое значение прошлого ответа обязано вернуться в следующем запросе, иначе 403
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto"
const [port, log] = process.argv.slice(2); fs.writeFileSync(log, "")
const sessions = new Map(), random = (bytes = 16) => crypto.randomBytes(bytes).toString("hex")
http.createServer((req, res) => { const parts = []; req.on("data", (c) => parts.push(c)); req.on("end", () => {
  const body = Buffer.concat(parts).toString(), url = new URL(req.url, "http://x"), path = url.pathname, form = new URLSearchParams(body)
  const session = sessions.get(/(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1])
  const signed = session !== undefined && req.headers.authorization === `Bearer ${session.token}`
  const send = (status, answer, headers = {}) => {
    fs.appendFileSync(log, JSON.stringify({ method: req.method, url: path, status }) + "\n")
    const isPage = typeof answer === "string"
    res.writeHead(status, { "content-type": isPage ? "text/html" : "application/json", ...headers }); res.end(isPage ? answer : JSON.stringify(answer))
  }
  const deny = (why) => send(403, { error: why })
  if (path === "/login" && req.method === "GET") {
    const id = random(), one = { csrf: random(), view: Buffer.from(random(24)).toString("base64"), state: `${random(6)}/${random(6)}+=`, code: random(12), token: random(20), xsrf: `${random(8)}+/=`, orders: [0, 1, 2].map(() => crypto.randomUUID()) }
    sessions.set(id, one)
    return send(200, `<html><!-- <input name="csrf" value="old"> --><form method="post"><input type="hidden" name="csrf" value="${one.csrf}"><input type="hidden" name="__VIEWSTATE" value="${one.view}"><input name="user"></form></html>`, { "set-cookie": [`sid=${id}; Path=/; HttpOnly`, `XSRF-TOKEN=${encodeURIComponent(one.xsrf)}; Path=/`] })
  }
  if (session === undefined) return deny("no session")
  if (path === "/login") return form.get("csrf") === session.csrf && form.get("__VIEWSTATE") === session.view ? send(302, "", { location: `/oauth/callback?code=${session.code}&state=${encodeURIComponent(session.state)}&page=2` }) : deny("csrf")
  if (path === "/oauth/callback") return url.searchParams.get("state") === session.state && url.searchParams.get("code") === session.code ? send(200, { access_token: session.token, user: form.get("user"), page: 2, ok: true }) : deny("state")
  if (!signed) return deny("token")
  if (path === "/api/orders") return send(200, { orders: session.orders.map((id, n) => ({ id, total: 42 + n, day: "2026-01-01" })) })
  const order = /^\/api\/orders\/(.+)$/.exec(path)?.[1]
  if (order) return session.orders.includes(order) ? send(200, { status: "new", total: 42 }) : deny("order")
  if (path === "/api/pay") { const { id } = JSON.parse(body); return session.orders.includes(id) && req.headers["x-xsrf-token"] === session.xsrf ? send(201, { paid: true }) : deny("pay") }
  send(404, { error: "not found" })
}) }).listen(Number(port), "127.0.0.1")
