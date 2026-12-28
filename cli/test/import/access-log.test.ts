// Журнал доступа (6.16): доли, пик, пять форматов, ни одного адреса в выводе и частота в итерациях.
import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  folderOperations,
  lineParser,
  LOG_FORMATS,
  LogStats,
  type AccessLogReport,
  type LogFormat,
} from "../../import/access-log.js"
import type { ExistingFolder } from "../../import/emit.js"
import { get } from "../../import/limits.js"
import { temporary } from "./helpers.js"

const CLI = join(import.meta.dir, "../../cli.ts")
const run = (args: readonly string[]) => {
  const done = Bun.spawnSync([process.execPath, CLI, ...args])
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() }
}

type Entry = Readonly<{ at: number; method: string; target: string; ip: string; agent: string; session: string }>
const START = Date.UTC(2026, 11, 12, 17, 0)
const two = (value: number) => String(value).padStart(2, "0")
const ALL =
  '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"'

const WRITERS: Readonly<Record<LogFormat, (entry: Entry) => string>> = {
  nginx: ({ at, method, target, ip, agent }) => {
    const time = new Date(at)
    return `${ip} - - [${two(time.getUTCDate())}/Dec/2026:${two(time.getUTCHours())}:${two(time.getUTCMinutes())}:${two(time.getUTCSeconds())} +0000] "${method} ${target} HTTP/1.1" 200 512 "-" "${agent}"`
  },
  apache: (entry) => WRITERS.nginx(entry),
  alb: ({ at, method, target, ip, agent }) =>
    `h2 ${new Date(at).toISOString()} app/shop/50dc6c495c0c9188 ${ip}:2817 10.0.0.1:80 0.000 0.001 0.000 200 200 34 366 "${method} https://shop.example.com:443${target} HTTP/2.0" "${agent}" ECDHE TLSv1.2 arn "Root=1-58" "shop.example.com" "-" 0`,
  cloudfront: ({ at, method, target, ip, agent }) => {
    const [date, time] = new Date(at).toISOString().split("T")
    const [path, query] = target.split("?")
    return [
      date,
      time!.slice(0, 8),
      "FRA2",
      "512",
      ip,
      method,
      "d1.cloudfront.net",
      path,
      "200",
      "-",
      agent.replaceAll(" ", "%20"),
      query ?? "-",
    ].join("\t")
  },
  json: ({ at, method, target, ip, agent, session }) =>
    JSON.stringify({
      ts: new Date(at).toISOString(),
      m: method,
      p: target,
      s: 200,
      ip,
      ua: agent,
      ctx: { sid: session },
    }),
}
const FIELDS = { time: "ts", method: "m", path: "p", status: "s" }

/** 10 000 запросов: 60 % карточек, 25 % поиска, 15 % корзины; пик — 1 200 в четвёртой минуте. */
function entries(): readonly Entry[] {
  const agent = "Mozilla/5.0 (X11; Linux x86_64)"
  const minutes = [2200 / 2, 1100, 1100, 1200, 1100, 1100, 1100, 1100, 1100, 1100]
  let index = 0
  return minutes.flatMap((size, minute) =>
    Array.from({ length: size }, (): Entry => {
      const kind = index % 20
      const number = index++
      return {
        at: START + minute * 60_000 + (number % 60) * 1000,
        method: kind >= 17 ? "POST" : "GET",
        target: kind < 12 ? `/catalog/${number}` : kind < 17 ? `/search?q=user${number}@mail.example.com` : "/cart",
        ip: `198.51.${number % 100}.${number % 250}`,
        agent,
        session: `s-${Math.floor(number / 20)}`,
      }
    }),
  )
}
const statsOf = (format: LogFormat, list: readonly Entry[], extra: readonly string[] = []) => {
  const stats = new LogStats(lineParser({ format, fields: format === "json" ? FIELDS : {} }))
  for (const line of [...extra, ...list.map(WRITERS[format])]) stats.add(line)
  return stats
}

describe("counting", () => {
  const list = entries()
  test("shares and the peak are exact, order does not matter", () => {
    const report = statsOf("nginx", list).report(50)
    expect(report.requests).toBe(11_100)
    expect(report.peak).toEqual({ rps: 20, requests: 1200, minute: "2026-12-12T17:03Z" })
    const shares = Object.fromEntries(report.templates.map(({ method, path, share }) => [`${method} ${path}`, share]))
    expect(shares["GET /catalog/{id}"]).toBeCloseTo(0.6, 3)
    expect(shares["GET /search"]).toBeCloseTo(0.25, 3)
    expect(shares["POST /cart"]).toBeCloseTo(0.15, 3)
    expect(statsOf("nginx", [...list].reverse()).report(50)).toEqual(report)
  })

  test("five formats give one report", () => {
    const reports = LOG_FORMATS.map((format) => statsOf(format, list).report(50))
    for (const report of reports) expect(report).toEqual(reports[0]!)
  })

  test("static files, bots, health checks and broken lines are counted apart", () => {
    const one = list[0]!
    const stats = statsOf(
      "nginx",
      [
        { ...one, target: "/app.js?v=1" },
        { ...one, agent: "Googlebot/2.1" },
        { ...one, target: "/healthz" },
        { ...one, agent: "kube-probe/1.29" },
        one,
      ],
      ["garbage"],
    )
    expect(stats.dropped).toEqual({ static: 1, bots: 1, health: 2 })
    expect([stats.requests, stats.bad, stats.badLines]).toEqual([1, 1, [1]])
  })

  test("a segment with many values is an id; a mail, a token and an address are hidden", () => {
    const one = list[0]!
    const word = (index: number) =>
      `${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(97 + Math.floor(index / 26))}-shop`
    const report = statsOf("nginx", [
      ...Array.from({ length: 60 }, (_, index) => ({ ...one, target: `/brand/${word(index)}/items` })),
      ...["/u/ann%40mail.example.com", "/u/203.0.113.9", `/u/${"xyz".repeat(20)}`].map((target) => ({
        ...one,
        target,
      })),
      ...["/a/one", "/a/two"].map((target) => ({ ...one, target })),
    ]).report(50)
    expect(report.templates.map(({ path }) => path)).toEqual(["/brand/{id}/items", "/u/{id}", "/a/one", "/a/two"])
  })

  test("templates are bounded and nothing is lost", () => {
    const one = list[0]!
    // Каждый сегмент меняется: слить нечего, кроме последнего.
    const many = Array.from({ length: 30_000 }, (_, index) => ({ ...one, target: `/x${index % 40}y/z${index}q` }))
    const report = statsOf("nginx", many).report(50)
    expect(report.templates.reduce((sum, { requests }) => sum + requests, 0) + report.rest.requests).toBe(30_000)
    expect(report.templates).toHaveLength(40)
  })

  test("a custom nginx format and a zone", () => {
    const parse = lineParser({
      format: "nginx",
      logFormat: '$http_x_sid|$time_iso8601|$request_method $request_uri "$http_user_agent"',
      fields: {},
      session: "http_x_sid",
    })
    expect(parse('abc|2026-12-12T20:14:05+03:00|GET /a/b?c=1 "x \\" y"')).toEqual({
      ms: Date.UTC(2026, 11, 12, 17, 14, 5),
      zone: 180,
      method: "GET",
      path: "/a/b",
      agent: 'x \\" y',
      session: "abc",
    })
    const stats = new LogStats(parse)
    stats.add('abc|2026-12-12T20:14:05+03:00|GET /a "x"')
    expect(stats.report(5).peak.minute).toBe("2026-12-12T20:14+03:00")
    expect(() => lineParser({ format: "nginx", logFormat: "$request", fields: {} })).toThrow(/time_local/u)
    expect(lineParser({ format: "nginx", logFormat: ALL, fields: {} })(WRITERS.nginx(list[0]!))).toMatchObject({
      path: "/catalog/0",
    })
  })
})

describe("the command", () => {
  const list = entries()
  const folder = (dir: string) => {
    const done = run([
      "import",
      write(
        dir,
        "a.txt",
        "curl https://shop.example.com/catalog/7\ncurl https://shop.example.com/search?q=tea\ncurl -X POST -d a=b https://shop.example.com/cart",
      ),
      "--out",
      join(dir, "LOAD"),
    ])
    expect(done.code).toBe(0)
    return join(dir, "LOAD")
  }
  const write = (dir: string, name: string, content: string | Uint8Array) => {
    writeFileSync(join(dir, name), content)
    return join(dir, name)
  }

  test("no address, mail or session value leaves the command", () => {
    const dir = temporary()
    const log = write(dir, "a.log.gz", gzipSync(list.map(WRITERS.json).join("\n")))
    const report = join(dir, "report.json")
    const done = run([
      "profile-from-log",
      log,
      "--format",
      "json",
      "--fields",
      "time=ts,method=m,path=p,ua=ua,session=ctx.sid",
      "--out",
      report,
    ])
    expect(done.code).toBe(0)
    const all = done.out + done.err + readFileSync(report, "utf8")
    expect(
      list
        .slice(0, 1000)
        .filter(({ ip, session }) => all.includes(ip) || all.includes(`"${session}"`) || all.includes(`${session} `)),
    ).toEqual([])
    expect(all).not.toContain("mail.example.com")
    expect(all).not.toContain("Mozilla")
    const chains = (JSON.parse(readFileSync(report, "utf8")) as AccessLogReport).chains
    expect(chains?.[0]).toEqual({ steps: ["GET /catalog/{id}", "GET /search", "POST /cart"], sessions: 555 })
  })

  test("a rate of requests becomes a rate of iterations", () => {
    const dir = temporary()
    const load = folder(dir)
    // Три шага workflow, 300 запросов/с в одной минуте.
    const minute = Array.from(
      { length: 18_000 },
      (_, index): Entry => ({
        ...list[0]!,
        at: START + (index % 60) * 1000,
        method: index % 3 === 2 ? "POST" : "GET",
        target: ["/catalog/7", "/search?q=x", "/cart"][index % 3]!,
      }),
    )
    const log = write(dir, "a.log", minute.map(WRITERS.nginx).join("\n"))
    const before = readFileSync(join(load, "README.md"), "utf8")
    const done = run(["profile-from-log", log, "--merge", load])
    expect([done.code, done.err]).toEqual([0, ""])
    const name = /arazzo: (\S+)/u.exec(before)![1]!
    const document: unknown = Bun.YAML.parse(readFileSync(join(load, name), "utf8"))
    expect(get(document, "x-capacitylab-load", "runs", "peak-1x")).toEqual({ rps: 100, duration: "10m" })
    expect(get(document, "x-capacitylab-load", "runs", "peak-3x")).toEqual({ rps: 300, duration: "10m" })
    expect(run(["check", load]).code).toBe(0)
    expect(run(["compile", load, "--profile", "peak-2x", "--target", "shop=http://127.0.0.1:9"]).code).toBe(0)
  })

  test("steps inside blocks and their branches count, switched off ones do not", () => {
    const step = (path: string) => ({ stepId: path, operationPath: `{$sourceDescriptions.a.url}#/paths/~1${path}/get` })
    const block = (settings: object) => ({ stepId: "b", "x-capacitylab-load": settings })
    const steps = [
      step("a"),
      block({
        repeat: 2,
        steps: [step("a"), block({ when: "x", steps: [step("b")], else: [step("a")] })],
      }),
      block({ choose: [{ weight: 1, steps: [step("b")] }] }),
      block({ disabled: "later", steps: [step("a")] }),
    ]
    const document = { workflows: [{ workflowId: "w", steps }], "x-capacitylab-load": { mix: { w: 1 } } }
    const found = folderOperations({ arazzo: JSON.stringify(document) } as ExistingFolder)
    expect(found.operations.map(({ segments }) => segments.join("/"))).toEqual(["/a", "/b"])
    expect(found.flows[0]!.operations).toEqual([0, 0, 1, 0, 1])
  })

  test("a wrong format, an unknown folder and nothing in common are errors", () => {
    const dir = temporary()
    const log = write(dir, "a.log", list.slice(0, 200).map(WRITERS.nginx).join("\n"))
    expect(run(["profile-from-log", log, "--format", "alb"])).toMatchObject({ code: 2 })
    expect(run(["profile-from-log", log, "--format", "alb"]).err).toContain("log_format")
    expect(run(["profile-from-log", log, "--merge", join(dir, "none")]).code).toBe(2)
    const packed = gzipSync(list.map(WRITERS.nginx).join("\n"))
    expect(run(["profile-from-log", write(dir, "cut.gz", packed.subarray(0, packed.length / 2))]).err).toContain(
      "file_unreadable",
    )
    const other = write(dir, "b.log", WRITERS.nginx({ ...list[0]!, target: "/none" }))
    expect(run(["profile-from-log", other, "--merge", folder(dir)]).err).toContain("log_no_match")
    const few = write(dir, "c.log", [...list.slice(0, 95).map(WRITERS.nginx), "x", "y", "z", "w", "v"].join("\n"))
    const warned = run(["profile-from-log", few])
    expect([warned.code, warned.err]).toEqual([0, expect.stringContaining("lines 96, 97, 98") as unknown as string])
  })
})
