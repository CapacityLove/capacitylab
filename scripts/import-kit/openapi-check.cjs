// openapi-check.cjs ОПИСАНИЕ ЖУРНАЛ ИМЯ — запросы на проводе проходят схемы описания
const fs = require("fs"), Ajv = require("ajv/dist/2020").default, formats = require("ajv-formats").default
const [spec, name] = [JSON.parse(fs.readFileSync(process.argv[2])), process.argv[4]]
const log = fs.readFileSync(process.argv[3], "utf8").trim().split("\n").map((line) => JSON.parse(line))
// readOnly в required действует только в ответах
const strip = (o) => { if (o && typeof o == "object") { if (o.required && o.properties) o.required = o.required.filter((k) => !o.properties[k]?.readOnly); Object.values(o).forEach(strip) } }
strip(spec)
const strict = new Ajv({ strict: false, allErrors: true }), loose = new Ajv({ strict: false, coerceTypes: "array" })
formats(strict); formats(loose); strict.addSchema({ $id: "s", ...spec })
let bad = 0, good = 0
for (const [path, item] of Object.entries(spec.paths)) for (const [method, op] of Object.entries(item)) {
  if (method == "parameters") continue
  const shape = new RegExp("^/api" + path.replace(/\{[^}]+\}/g, "([^/]+)") + "$")
  const hit = log.find((r) => r.method == method.toUpperCase() && shape.test(new URL(r.url, "http://x").pathname)), errors = []
  if (!hit) errors.push("нет на проводе")
  else {
    const url = new URL(hit.url, "http://x")
    for (const p of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
      const raw = p.in == "query" ? url.searchParams.getAll(p.name) : p.in == "header" ? [hit.headers[p.name.toLowerCase()]].filter(Boolean) : [shape.exec(url.pathname)[1]]
      if (!raw.length) { if (p.required) errors.push("нет " + p.name); continue }
      if (!loose.validate({ type: "object", properties: { v: p.schema } }, { v: p.schema.type == "array" ? raw : raw[0] })) errors.push(p.name + " " + loose.errorsText())
    }
    const content = op.requestBody?.content
    if (content) {
      const type = Object.keys(content).find((k) => hit.headers["content-type"].startsWith(k)), { schema } = content[type]
      const body = type.includes("json") ? JSON.parse(hit.body) : Object.fromEntries(new URLSearchParams(hit.body))
      if (!strict.validate(schema.$ref ? { $ref: "s" + schema.$ref } : schema, body)) errors.push(strict.errorsText())
    }
  }
  if (errors.length) { bad = 1; console.log("РАЗНО ", name, method, path, errors.join("; ")) } else good++
}
if (!bad) console.log(`ok     ${name}: ${good} операций по схеме`)
process.exit(bad)
