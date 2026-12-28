// node visit.mjs ПОРТ ЖУРНАЛ — вход пользователя, выдача токенов OAuth2 и вызовы gRPC (`h2c` на ПОРТ+1): что пришло, то и в журнале
import http from "node:http"; import http2 from "node:http2"; import fs from "node:fs"
const [port, log] = process.argv.slice(2); fs.writeFileSync(log, ""); let users = 0
const write = (row) => fs.appendFileSync(log, `${JSON.stringify(row)}\n`)
http.createServer((req, res) => { let body = ""; req.on("data", (part) => (body += part)); req.on("end", () => {
  const { host, authorization = "", cookie = "" } = req.headers
  const send = (status, answer, headers = {}) => { write({ method: req.method, url: req.url, host, authorization, cookie, body, status }); res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(answer)) }
  if (req.url === "/login") return send(200, { token: `t-${++users}` }, { "set-cookie": `sid=s-${users}; Path=/` })
  if (req.url === "/token") {
    const form = new URLSearchParams(body), basic = Buffer.from(authorization.replace(/^Basic /, ""), "base64").toString()
    const isClient = basic === "shop:kit-client-secret" || (form.get("client_id") === "shop" && form.get("client_secret") === "kit-client-secret")
    const isPerson = form.get("grant_type") === "client_credentials" || (form.get("username") === "anna" && form.get("password") === "kit-pass-55")
    return isClient && isPerson ? send(200, { access_token: `oauth-${form.get("grant_type")}`, token_type: "Bearer", expires_in: 3600 }) : send(401, { error: "invalid_client" })
  }
  if (req.url.startsWith("/oauth")) return send(authorization.startsWith("Bearer oauth-") ? 200 : 401, {})
  send(200, { ok: true })
}) }).listen(Number(port), "127.0.0.1")
// Поля верхнего уровня по порядку номеров: k6 пишет их вразброс, сообщение то же
const ordered = (bytes) => {
  const fields = []; let at = 0
  const varint = () => { let value = 0, shift = 1; for (;;) { const byte = bytes[at++]; value += (byte & 127) * shift; if (byte < 128) return value; shift *= 128 } }
  while (at < bytes.length) {
    const from = at, tag = varint(), wire = tag % 8
    if (wire === 0) varint(); else if (wire === 2) { const size = varint(); at += size } else at += wire === 1 ? 8 : 4
    fields.push([Math.floor(tag / 8), bytes.subarray(from, at).toString("hex")])
  }
  return fields.sort(([a], [b]) => a - b).map(([, hex]) => hex).join("")
}
// Ответ на всё — сообщение с полем 1 "c-7"; `/…/Missing` отвечает NOT_FOUND
http2.createServer().on("stream", (stream, headers) => {
  const parts = []; stream.on("data", (part) => parts.push(part)); stream.on("end", () => {
    const missing = headers[":path"].endsWith("/Missing")
    write({ url: headers[":path"], who: headers["x-who"], type: headers["content-type"], message: ordered(Buffer.concat(parts).subarray(5)), missing })
    if (missing) return stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "5" }, { endStream: true })
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true })
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" })); stream.end(Buffer.from("00000000050a03632d37", "hex"))
  })
}).listen(Number(port) + 1, "127.0.0.1")
