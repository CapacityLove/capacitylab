// Стенд магазина: node shop.mjs ПОРТ ЖУРНАЛ — отвечает так, как записано в образцах, и пишет запросы
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto"
const [port, log] = process.argv.slice(2); fs.writeFileSync(log, "")
const json = (res, status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)) }
const server = http.createServer((req, res) => { const parts = []; req.on("data", (c) => parts.push(c)); req.on("end", () => {
  const body = Buffer.concat(parts), url = new URL(req.url, "http://x"), path = url.pathname, signed = /^Bearer \S+/.test(req.headers.authorization ?? "") || /^Basic \S+/.test(req.headers.authorization ?? "")
  let status = 200
  const say = (s, b, h) => { status = s; json(res, s, b, h) }
  if (path === "/catalog" || path === "/orders") { res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=stand-1; Path=/" }); res.end("<html><form><input name='csrf' value='c1'></form></html>") }
  else if (path === "/api/products") say(200, { items: [{ id: 42, sku: "kettle-17" }], page: Number(url.searchParams.get("page") ?? 1) })
  else if (/^\/api\/products\/\d+$/.test(path)) say(200, { id: Number(path.split("/").at(-1)), title: "Чайник" })
  else if (path === "/api/login") { const b = JSON.parse(body); say(b.password ? 200 : 400, { token: "tok-" + crypto.randomUUID(), user: { id: 7 } }) }
  else if (path === "/api/orders" && req.method === "GET") say(signed ? 200 : 401, { orders: [] })
  else if (path === "/api/orders") say(signed ? 201 : 401, { id: 1001, status: "new" })
  else if (/^\/api\/orders\/\d+$/.test(path)) say(signed ? (req.method === "DELETE" ? 204 : 200) : 401, { id: 1001, status: "paid" })
  else if (path === "/cart") say(200, { ok: true, form: [...new URLSearchParams(body.toString())] })
  else if (path === "/old") { status = 302; res.writeHead(302, { location: "/catalog" }); res.end() }
  else if (path === "/graphql") say(200, { data: { cart: { total: 990 } } })
  else if (path === "/avatar") say(201, { bytes: body.length })
  else say(404, { error: "not found" })
  fs.appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, status, headers: req.headers, body: body.toString() }) + "\n")
}) })
server.on("upgrade", (req, socket) => { // минимальный WebSocket: на каждое сообщение отвечает {"type":"ack"}
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  fs.appendFileSync(log, JSON.stringify({ method: "WS", url: req.url, status: 101, headers: req.headers, body: "" }) + "\n")
  let buffer = Buffer.alloc(0)
  socket.on("data", (chunk) => { buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 6) { const op = buffer[0] & 15; let len = buffer[1] & 127, at = 2; if (len === 126) { len = buffer.readUInt16BE(2); at = 4 } const mask = buffer.subarray(at, at + 4); if (buffer.length < at + 4 + len) return
      const text = Buffer.from(buffer.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]).toString(); buffer = buffer.subarray(at + 4 + len)
      if (op === 8) { socket.end(Buffer.from([0x88, 0])); return }
      if (op === 1) { fs.appendFileSync(log, JSON.stringify({ method: "FRAME", url: req.url, status: 0, headers: {}, body: text }) + "\n"); const out = Buffer.from('{"type":"ack"}'); socket.write(Buffer.concat([Buffer.from([0x81, out.length]), out])) } } })
  socket.on("error", () => {})
})
server.listen(Number(port), "127.0.0.1")
