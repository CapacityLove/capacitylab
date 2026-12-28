// JMeter (6.13): область действия, данные, извлечения, проверки, управление и нагрузка; каждый элемент учтён раз.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { capabilityTable } from "../../import/capabilities.js"
import { NO_FORMAT_OPTIONS } from "../../import/format.js"
import { readJmeter } from "../../import/jmeter.js"
import { fieldsOf, get, listOf } from "../../import/limits.js"
import { Reporter } from "../../import/report.js"
import { Secrets } from "../../import/secrets.js"
import { codes, importText, sourceFile, requestStepsOf, stepsOf, type SourceOptions, type Written } from "./helpers.js"

const SAMPLES = join(import.meta.dir, "samples/jmeter")
const sample = (name: string) => readFileSync(join(SAMPLES, name), "utf8")
const neighbours = { "data/users.csv": sample("data/users.csv") }
const run = (name: string, options: SourceOptions = {}) =>
  importText("jmeter", { [name]: sample(name) }, { neighbours, ...options })
const load = (written: Written) => get(written.document, "x-capacitylab-load")
const step = (written: Written, id: string) => requestStepsOf(written.document).find(({ stepId }) => stepId === id)
const off = (value: unknown) => get(value, "x-capacitylab-load", "disabled") !== undefined
const header = (value: unknown, name: string) =>
  listOf(get(value, "parameters")).find((item) => String(get(item, "name")).toLowerCase() === name.toLowerCase())

/** План из одной группы: элементы `body` внутри неё, `plan` — рядом. */
const jmx = (body: string, thread = "", plan = "") => `<?xml version="1.0"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
<TestPlan testclass="TestPlan" testname="t"/><hashTree>${plan}
<ThreadGroup testclass="ThreadGroup" testname="g">${thread}</ThreadGroup><hashTree>${body}</hashTree>
</hashTree></hashTree></jmeterTestPlan>`
const http = (path: string, kids = "") =>
  `<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="${path}"><stringProp name="HTTPSampler.domain">shop.example.com</stringProp><stringProp name="HTTPSampler.path">${path}</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree>${kids}</hashTree>`
const props = (values: Readonly<Record<string, string | number | boolean>>) =>
  Object.entries(values)
    .map(([name, value]) => `<stringProp name="${name}">${value}</stringProp>`)
    .join("")
const element = (kind: string, values: Readonly<Record<string, string | number | boolean>>) =>
  `<${kind} testclass="${kind}" testname="${kind}">${props(values)}</${kind}><hashTree/>`
const imported = (text: string, options: SourceOptions = {}) => importText("jmeter", { "p.jmx": text }, options)

describe("the shop plan", () => {
  const written = run("01-shop.jmx")
  test("passes check; names, order and load", () => {
    expect(written.checked.problem).toBeUndefined()
    expect(requestStepsOf(written.document).map(({ stepId }) => stepId)).toEqual([
      "catalog",
      "product",
      "login",
      "create_order",
      "cart",
    ])
    expect(get(load(written), "runs", "jmeter")).toMatchObject({ users: 100, rampUp: "60s", duration: "540s" })
  })

  test("timers of the scope add up before each request", () => {
    const pause = (id: string) => get(step(written, id), "x-capacitylab-client", "pause", "before")
    expect(pause("catalog")).toBe("1s")
    expect(pause("product")).toBe("1500ms-2s")
  })

  test("the nearest header wins, data and outputs keep their types", () => {
    expect(get(header(step(written, "catalog"), "X-Client"), "value")).toBe("group")
    expect(get(header(step(written, "login"), "X-Client"), "value")).toBe("request")
    expect(JSON.stringify(step(written, "catalog"))).toContain("$response.body#/items/0/id")
    expect(JSON.stringify(written.document)).toContain("sequential")
    expect(JSON.stringify([written.files, written.report])).not.toContain("S3cret-pass-01")
  })

  test("a property from a file replaces the default", () => {
    const other = run("01-shop.jmx", {
      environments: [sourceFile("user.properties", "# comment\npassword = Other-pass-77\n")],
    })
    expect([...other.secrets.values()]).toContain("Other-pass-77")
  })
})

describe("scope", () => {
  test("headers and defaults on three levels, encoded arguments", () => {
    const written = run("06-scope.jmx")
    const [inherits, overrides, encoded, raw] = requestStepsOf(written.document)
    expect(get(inherits, "operationPath")).toContain("~1catalog")
    expect(get(header(inherits, "x-client"), "value")).toBe("group")
    expect(get(header(overrides, "x-client"), "value")).toBe("controller")
    expect(get(header(encoded, "q"), "value")).toBe("a b")
    expect(get(header(raw, "q"), "value")).toBe("a b&c")
    expect(get(header(raw, "page"), "value")).toBe("2")
  })

  test("two groups with a CSV variable of one name read their own files", () => {
    const csv = (file: string) => element("CSVDataSet", { filename: file, variableNames: "id", delimiter: "," })
    const second = `<ThreadGroup testclass="ThreadGroup" testname="h"/><hashTree>${csv("b.csv")}${http("/b/${id}")}</hashTree>`
    const written = imported(jmx(`${csv("a.csv")}${http("/a/${id}")}`, "", second), {
      neighbours: { "a.csv": "1\n2\n", "b.csv": "7\n8\n" },
    })
    expect(written.checked.problem).toBeUndefined()
    expect(JSON.stringify(fieldsOf(get(load(written), "inputs")))).toMatch(/a\.csv|"a"/u)
    expect(Object.keys(written.files).filter((name) => name.startsWith("data/"))).toHaveLength(2)
  })
})

describe("what has no counterpart", () => {
  const written = run("05-hard.jmx")
  test("readers of JDBC and of a script are switched off and named", () => {
    expect(written.checked.problem).toBeUndefined()
    for (const id of ["by_id", "by_login", "signed"]) expect(off(step(written, id))).toBe(true)
    const [jdbc] = written.items.filter(({ element: text }) => text.startsWith("JDBCSampler"))
    expect(jdbc?.dependents).toHaveLength(2)
    expect(written.items.find(({ element: text }) => text.startsWith("JSR223Sampler"))?.code).toBe("script")
  })
  test("a known condition is decided, an unknown one switches its steps off", () => {
    expect(off(step(written, "if_new_new"))).toBe(false)
    expect(off(step(written, "if_token_old") ?? step(written, "old"))).toBe(true)
  })
  test("a module, a percentage, a loop and once-only", () => {
    const ids = requestStepsOf(written.document)
      .filter((item) => !off(item))
      .map(({ stepId }) => String(stepId))
    expect(ids.some((id) => id.endsWith("common_step"))).toBe(true)
    const block = (inner: string) =>
      stepsOf(written.document).find((item) => JSON.stringify(item).includes(`"stepId":"${inner}"`))
    expect(get(block("again"), "x-capacitylab-load", "repeat")).toBe(2)
    expect(get(block("rare"), "x-capacitylab-load", "choose")).toMatchObject([{ weight: 10 }, { weight: 90 }])
    expect(codes(written.items)).toEqual(
      expect.arrayContaining(["lost/once_only", "lost/listener", "lost/unsupported_element"]),
    )
  })
  test("a CSS selector of an input becomes the XPath that works today", () => {
    expect(JSON.stringify(step(written, "page"))).toContain("//input[@name='csrf']/@value")
    expect(off(step(written, "post_page"))).toBe(false)
  })
})

test.each(["01-shop", "02-concurrency", "03-ultimate", "04-shaping", "05-hard", "06-scope"])(
  "%s: every element is counted once",
  (name) => {
    const text = sample(`${name}.jmx`)
    const { count } = readJmeter({
      file: sourceFile(`${name}.jmx`, text),
      neighbours: {
        read: (path) => (path === "data/users.csv" ? sourceFile(path, neighbours["data/users.csv"]).bytes : undefined),
      },
      report: new Reporter(),
      secrets: new Secrets(),
      table: capabilityTable,
      options: NO_FORMAT_OPTIONS,
    })
    // Элементы дерева и только они носят `testname` и стоят не внутри свойства.
    const listed = [...text.matchAll(/<(?!elementProp)[\w.]+ [^>]*testname=/gu)].length
    expect(count.elements).toBe(listed)
    expect(count.moved + count.lost + count.quiet).toBe(listed)
  },
)

describe("load", () => {
  const profile = (written: Written) => get(load(written), "runs", "jmeter")
  const thread = (values: Readonly<Record<string, string | number | boolean>>) =>
    props({ "ThreadGroup.scheduler": true, "LoopController.loops": -1, ...values })

  test("groups of the plugins", () => {
    expect(profile(run("02-concurrency.jmx"))).toMatchObject({ users: 40, rampUp: "120s", duration: "600s" })
    const waves = run("03-ultimate.jmx")
    expect(waves.checked.problem).toBeUndefined()
    expect(get(profile(waves), "users")).toEqual(["10:30s", "10:30s", "30:30s", "20:10s", "20:50s", "0:10s"])
    expect(codes(waves.items)).not.toContain("lost/closed_stages")
    const stepping = imported(
      jmx(http("/a"))
        .replace('<ThreadGroup testclass="ThreadGroup"', '<SteppingThreadGroup testclass="SteppingThreadGroup"')
        .replace(
          "</ThreadGroup>",
          `${props({ "ThreadGroup.num_threads": 25, "Start users count": 10, "Start users period": 30, flighttime: 60 })}</SteppingThreadGroup>`,
        ),
    )
    expect(stepping.checked.problem).toBeUndefined()
    expect(profile(stepping)).toMatchObject({ startUsers: 0, users: ["=10:30s", "=20:30s", "=25:60s"] })
    expect(profile(run("04-shaping.jmx"))).toEqual({ stages: "10:60s,10:300s", start: 0.5, maxVUs: 50 })
  })

  test("a throughput of all threads is a ceiling of iterations", () => {
    const timer = element("ConstantThroughputTimer", { throughput: 600, calcMode: 1 })
    const written = imported(
      jmx(
        `${http("/a")}${http("/b")}${http("/c")}${timer}`,
        thread({ "ThreadGroup.num_threads": 10, "ThreadGroup.duration": 60 }),
      ),
    )
    expect(get(profile(written), "maxRate")).toBe(3.333)
    expect(codes(written.items)).toContain("changed/rate_from_requests")
  })

  test("a throughput of one thread is a pace of its user", () => {
    const written = imported(
      jmx(
        `${http("/a")}${http("/b")}${element("ConstantThroughputTimer", { throughput: 30, calcMode: 0 })}`,
        thread({ "ThreadGroup.num_threads": 10, "ThreadGroup.duration": 60 }),
      ),
    )
    expect(written.checked.problem).toBeUndefined()
    expect(get(load(written), "model", "pace")).toBe("4000ms")
    expect(codes(written.items)).not.toContain("lost/pacing")
  })

  test("an open model: rates between arrivals, random is Poisson", () => {
    const written = imported(
      jmx(http("/a"))
        .replace('<ThreadGroup testclass="ThreadGroup"', '<OpenModelThreadGroup testclass="OpenModelThreadGroup"')
        .replace(
          "</ThreadGroup>",
          `${props({ "OpenModelThreadGroup.schedule": "rate(0/s) random_arrivals(1 min) rate(600/min) random_arrivals(5 min) rate(600/min)" })}</OpenModelThreadGroup>`,
        ),
    )
    expect(profile(written)).toEqual({ stages: "10:60s,10:300s", start: 0 })
    expect(get(load(written), "model", "arrivals")).toBe("poisson")
  })

  test("a number of loops ends the run", () => {
    const written = imported(jmx(http("/a"), props({ "ThreadGroup.num_threads": 3, "LoopController.loops": 5 })))
    expect(written.checked.problem).toBeUndefined()
    expect(profile(written)).toMatchObject({ users: 3, iterationsPerUser: 5 })
    expect(codes(written.items)).toContain("changed/budget_deadline")
  })

  test("groups of one length are one closed load, their threads are weights", () => {
    const group = (name: string, threads: number) =>
      `<ThreadGroup testclass="ThreadGroup" testname="${name}">${thread({ "ThreadGroup.num_threads": threads, "ThreadGroup.duration": 60 })}</ThreadGroup><hashTree>${http(`/${name}`)}</hashTree>`
    const written = imported(
      jmx(http("/x"), thread({ "ThreadGroup.num_threads": 30, "ThreadGroup.duration": 60 }), group("other", 10)),
    )
    expect(profile(written)).toMatchObject({ users: 40, duration: "60s" })
    expect(get(load(written), "mix")).toEqual({ other: 10, g: 30 })
  })
})

describe("guards", () => {
  test("a declaration of entities is refused before parsing", () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><jmeterTestPlan>&b;</jmeterTestPlan>`
    expect(() => imported(bomb)).toThrow(/DOCTYPE/u)
    expect(() => imported(`<!DOCTYPE x SYSTEM "file:///etc/passwd"><jmeterTestPlan/>`)).toThrow(/DOCTYPE/u)
    expect(() => imported("<jmeterTestPlan><hashTree>&unknown;</hashTree></jmeterTestPlan>")).toThrow(/not valid XML/u)
  })
  test("nesting and a module that calls itself are refused", () => {
    expect(() =>
      imported(`<jmeterTestPlan>${"<hashTree>".repeat(300)}${"</hashTree>".repeat(300)}</jmeterTestPlan>`),
    ).toThrow(/deeper/u)
    const self = `<GenericController testclass="GenericController" testname="loop"/><hashTree><ModuleController testclass="ModuleController" testname="m"><collectionProp name="ModuleController.node_path"><stringProp name="1">t</stringProp><stringProp name="2">g</stringProp><stringProp name="3">loop</stringProp></collectionProp></ModuleController><hashTree/></hashTree>`
    expect(() => imported(jmx(self))).toThrow(/calls itself/u)
  })
  test("a table from another machine is a loss, not an invented row", () => {
    const written = imported(
      jmx(`${element("CSVDataSet", { filename: "C:\\Users\\me\\ids.csv", variableNames: "id" })}${http("/a/${id}")}`),
    )
    expect(codes(written.items)).toContain("lost/file_missing")
    expect(off(requestStepsOf(written.document)[0])).toBe(true)
  })
})

describe("what the review of the importer found", () => {
  const waves = (rows: ReadonlyArray<readonly number[]>) =>
    jmx(http("/a"))
      .replace(
        '<ThreadGroup testclass="ThreadGroup"',
        '<kg.apc.jmeter.x.UltimateThreadGroup testclass="kg.apc.jmeter.x.UltimateThreadGroup"',
      )
      .replace(
        "</ThreadGroup>",
        `<collectionProp name="ultimatethreadgroupdata">${rows
          .map(
            (row, index) =>
              `<collectionProp name="${index}">${row.map((cell, at) => `<stringProp name="${at}">${cell}</stringProp>`).join("")}</collectionProp>`,
          )
          .join("")}</collectionProp></kg.apc.jmeter.x.UltimateThreadGroup>`,
      )

  test("a jump of an Ultimate Thread Group stays a jump", () => {
    const profile = (rows: ReadonlyArray<readonly number[]>) => get(load(imported(waves(rows))), "runs", "jmeter")
    expect(profile([[50, 300, 0, 60, 0]])).toMatchObject({ startUsers: 0, users: ["0:300s", "=50:60s"] })
    expect(
      profile([
        [100, 0, 0, 60, 0],
        [10, 0, 0, 600, 0],
      ]),
    ).toMatchObject({ startUsers: 110, users: ["110:60s", "=10:540s"] })
  })

  test("a condition on a variable that the plan rewrites is not decided at import", () => {
    const text = jmx(
      http(
        "/a",
        element("RegexExtractor", {
          "RegexExtractor.refname": "flag",
          "RegexExtractor.regex": "flag=(\\w+)",
          "RegexExtractor.template": "$1$",
        }),
      ) +
        `<IfController testclass="IfController" testname="if">${props({ "IfController.condition": "&quot;${flag}&quot;==&quot;true&quot;" })}</IfController><hashTree>${http("/b")}</hashTree>`,
      "",
      `<Arguments testclass="Arguments" testname="v"><collectionProp name="Arguments.arguments"><elementProp name="flag" elementType="Argument">${props({ "Argument.name": "flag", "Argument.value": "false" })}</elementProp></collectionProp></Arguments><hashTree/>`,
    )
    expect(requestStepsOf(imported(text).document)).toHaveLength(2)
  })

  test("a date shifted by days keeps the shift", () => {
    const text = (shift: string) =>
      JSON.stringify(imported(jmx(http(`/d/\${__timeShift(yyyy-MM-dd,,${shift},,)}`))).document)
    expect(text("P10D")).toContain('"from":10')
    expect(text("-P3D")).toContain('"from":-3')
    expect(text("PT5M")).not.toContain('"from":0')
  })
})
