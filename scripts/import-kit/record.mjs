// node record.mjs АДРЕС ФАЙЛ.har — проходит сессию стенда session.mjs как браузер и пишет её запись
import fs from "node:fs"
const [base, file] = process.argv.slice(2), entries = [], jar = new Map()
async function send(method, path, { headers = {}, form, json } = {}) {
  const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : undefined
  const type = form ? "application/x-www-form-urlencoded" : "application/json"
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ")
  const sent = { accept: "*/*", ...(cookie ? { cookie } : {}), ...(body ? { "content-type": type } : {}), ...headers }
  const started = new Date(), answer = await fetch(base + path, { method, headers: sent, body, redirect: "manual" }), text = await answer.text()
  const list = (record) => Object.entries(record).map(([name, value]) => ({ name, value }))
  for (const line of answer.headers.getSetCookie()) { const [name, ...value] = line.split(";")[0].split("="); jar.set(name, value.join("=")) }
  if (answer.status >= 400) throw new Error(`${method} ${path}: ${answer.status}`)
  entries.push({ startedDateTime: started.toISOString(), time: 5, request: { method, url: base + path, headers: list(sent), queryString: [], cookies: [], ...(body ? { postData: { mimeType: type, text: body } } : {}) }, response: { status: answer.status, headers: [...answer.headers].map(([name, value]) => ({ name, value })), content: { mimeType: answer.headers.get("content-type") ?? "", text } } })
  return { text, answer }
}
const page = (await send("GET", "/login")).text, field = (name) => new RegExp(`(?<!-- )<input type="hidden" name="${name}" value="([^"]*)"`).exec(page)[1]
const { answer } = await send("POST", "/login", { form: { csrf: field("csrf"), __VIEWSTATE: field("__VIEWSTATE"), user: "anna-petrova-2026", password: "Pw-anna-2026!" } })
const { access_token } = JSON.parse((await send("GET", answer.headers.get("location"))).text), headers = { authorization: `Bearer ${access_token}` }
const { orders } = JSON.parse((await send("GET", "/api/orders?page=2&since=2026-01-01", { headers })).text)
await send("GET", `/api/orders/${orders[1].id}`, { headers })
await send("POST", "/api/pay", { headers: { ...headers, "x-xsrf-token": decodeURIComponent(jar.get("XSRF-TOKEN")) }, json: { id: orders[1].id, count: 42, confirm: true } })
fs.writeFileSync(file, JSON.stringify({ log: { version: "1.2", creator: { name: "record.mjs", version: "1" }, entries } }))
