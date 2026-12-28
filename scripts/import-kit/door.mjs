// node door.mjs ПОРТ ЖУРНАЛ — дверь с digest (RFC 7616, MD5, qop=auth) и `/jwt` с HS256; пишет принятые и отвергнутые
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto"
const [port, log] = process.argv.slice(2); const [USER, PASSWORD, KEY] = ["admin", "door-pass-7", "k3y-of-forty-characters-for-hs256-abcdef"]
const md5 = (text) => crypto.createHash("md5").update(text).digest("hex"); const nonces = new Map(); fs.writeFileSync(log, "")
const opens = (method, url, header) => {
  const f = Object.fromEntries([...header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map(([, name, quoted, bare]) => [name, quoted ?? bare]))
  const count = parseInt(f.nc, 16); if (!nonces.has(f.nonce) || !(count > nonces.get(f.nonce)) || f.uri !== url || f.username !== USER) return false
  if (f.response !== md5(`${md5(`${USER}:door:${PASSWORD}`)}:${f.nonce}:${f.nc}:${f.cnonce}:${f.qop}:${md5(`${method}:${url}`)}`)) return false
  nonces.set(f.nonce, count); return true
}
const claims = (header) => {
  const [head, body, sign] = header.replace(/^Bearer /, "").split("."); if (sign !== crypto.createHmac("sha256", KEY).update(`${head}.${body}`).digest("base64url")) return
  const own = JSON.parse(Buffer.from(body, "base64url")); return own.exp > Date.now() / 1000 ? own : undefined
}
http.createServer((req, res) => { req.resume(); req.on("end", () => {
  const auth = req.headers.authorization ?? ""; const isToken = req.url.startsWith("/jwt"); const own = isToken && auth !== "" ? claims(auth) : undefined
  const status = (isToken ? own?.sub === "u-1" : auth.startsWith("Digest ") && opens(req.method, req.url, auth)) ? 200 : 401
  fs.appendFileSync(log, `${JSON.stringify({ url: req.url, status, called: auth === "" })}\n`)
  if (status === 200) return res.end("{}")
  const nonce = crypto.randomBytes(12).toString("hex"); nonces.set(nonce, 0)
  res.writeHead(401, { "www-authenticate": `Digest realm="door", qop="auth", algorithm=MD5, nonce="${nonce}"` }); res.end()
}) }).listen(Number(port), "127.0.0.1")
