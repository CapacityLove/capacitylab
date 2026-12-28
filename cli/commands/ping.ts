import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import { importResult } from "../import/limits.js"
import { quickFolder } from "../import/quick.js"
import { writeFolder } from "../import/write.js"
import { addData, endWith } from "../output.js"
import {
  askedFolder,
  certificateDates,
  checksOf,
  EXPECT_MAX,
  onlyStep,
  PING_PASSWORD,
  pingLines,
  pingOf,
  selectorOf,
} from "../ping.js"
import {
  compileFlags,
  existingFile,
  repeated,
  secretDataFlag,
  secretSources,
  text,
  toggle,
  usage,
} from "../run-options.js"
import { prepareLive, readFolder } from "./folder.js"

const pair = (flag: string, raw: string): Result.Result<readonly [string, string], string> => {
  const at = raw.indexOf("=")
  return at <= 0 ? Result.fail(`${flag} takes name=value`) : Result.succeed([raw.slice(0, at), raw.slice(at + 1)])
}
const pairs = (flag: string, raw: readonly string[]) => usage(Result.all(raw.map((one) => pair(flag, one))))

export const ping = Command.make(
  "ping",
  {
    address: Argument.String("url").pipe(
      Argument.withDescription("The address, e.g. https://shop.example.com/api/items; with --step, the LOAD/ folder"),
    ),
    step: text(
      "step",
      "<workflow/step>",
      "Send this step of the folder instead of an address, with its inputs and secrets",
    ),
    method: text("request", "<method>", "HTTP method (default: GET, POST with a body)").pipe(Flag.withAlias("X")),
    header: repeated(
      "header",
      "<'Name: value'>",
      "A header; repeatable. A credential goes by name in single quotes, -H 'Authorization: Bearer $API_TOKEN'",
    ).pipe(Flag.withAlias("H")),
    query: repeated("query", "<name=value>", "A query parameter, encoded for you (repeatable)"),
    form: repeated("form", "<name=value>", "A form field, encoded for you; a whole '$NAME' is a secret (repeatable)"),
    json: text("json-body", "<json>", "A JSON body; a string that is a whole '$NAME' is a secret"),
    data: text("data", "<text>", "A body as a form (a=1&b=2), or of the type given by -H 'Content-Type: …'"),
    basic: text("basic", "<login>", `Sign in with this login; the password is the secret ${PING_PASSWORD}`),
    expect: repeated(
      "expect",
      "<condition>",
      `A check as in successCriteria: '$statusCode == 200', '$response.body#/ok == true' (repeatable, up to ${EXPECT_MAX}). Exit code 3 when one fails; without it any answer is a success`,
    ),
    select: text(
      "select",
      "<pointer|JSONPath|css:…>",
      "Print this part of the answer: /items/0/id or $.items[0].id of JSON, css:h1 of a page",
    ),
    http1: toggle("http1", "Speak HTTP/1.1 even when the server offers HTTP/2"),
    body: toggle("body", "Print the body, its secrets hidden; without it the body is neither printed nor kept"),
    engineFile: existingFile("engine-file", "<path>", "The engine binary instead of the downloaded one"),
    yes: toggle("yes", "Download the engine, and load an environment with `confirm`, without asking"),
    caCert: existingFile("ca-cert", "<path>", "Root CA PEM bundle, trusted on top of the system roots"),
    secretsFile: existingFile("secrets-file", "<path>", "Secrets as NAME=value lines"),
    secretSources,
    secretData: secretDataFlag,
    compile: compileFlags,
  },
  Effect.fnUntraced(function* (options) {
    const { address, step, compile } = options
    const made = [options.method, options.json, options.data, options.basic, options.select, options.header[0]]
    const own = [...made, options.query[0], options.form[0], options.expect[0]].some((flag) => flag !== undefined)
    if (step !== undefined && (own || options.http1))
      return yield* new UsageError({
        message: "--step sends the step as the folder writes it: drop the request's flags",
      })
    if (step === undefined && (compile.target.length > 0 || compile.env !== undefined))
      return yield* new UsageError({ message: "--target and --env go with --step and a LOAD/ folder" })
    if (options.expect.length > EXPECT_MAX) return yield* new UsageError({ message: `--expect: at most ${EXPECT_MAX}` })
    if (options.form.length > 0 && (options.data !== undefined || options.json !== undefined))
      return yield* new UsageError({ message: "--form, --data and --json-body exclude each other" })
    const select = options.select === undefined ? undefined : yield* usage(selectorOf(options.select))
    const query = yield* pairs("--query", options.query)
    const form = yield* pairs("--form", options.form)
    // A whole `$NAME` stays as written: it is the name of a secret.
    const encoded = form
      .map(
        ([name, value]) => `${encodeURIComponent(name)}=${/^\$\w+$/u.test(value) ? value : encodeURIComponent(value)}`,
      )
      .join("&")

    const temporary = mkdtempSync(join(tmpdir(), "capacitylab-ping-"))
    const written = Effect.gen(function* () {
      const url = URL.parse(address)
      if (url === null)
        return yield* new UsageError({ message: `ping takes a full URL, e.g. https://shop.example.com/api/items` })
      for (const [name, value] of query) url.searchParams.append(name, value)
      const built = yield* Effect.mapError(
        Effect.suspend(() =>
          Effect.fromResult(
            importResult(() =>
              quickFolder({
                url: query.length === 0 ? address : url.href,
                headers: options.header,
                expectStatus: 200,
                rps: 1,
                durationSeconds: 1,
                local: true,
                ...(options.method === undefined ? {} : { method: options.method }),
                ...(options.json === undefined ? {} : { json: options.json }),
                ...(form.length > 0 ? { data: encoded } : options.data === undefined ? {} : { data: options.data }),
              }),
            ),
          ),
        ),
        ({ code, message }) => new UsageError({ code, message: `${code}: ${message}` }),
      )
      const dir = join(temporary, "LOAD")
      const asked = askedFolder(built.files, {
        expect: options.expect,
        http1: options.http1,
        ...(select === undefined ? {} : { select }),
        ...(options.basic === undefined ? {} : { basic: options.basic }),
      })
      const checked = writeFolder(dir, asked, "new")
      if (checked.problem !== undefined) return yield* new UsageError({ message: checked.problem })
      return { dir, target: [built.origin] }
    })
    const work = Effect.gen(function* () {
      const { dir, target } = step === undefined ? yield* written : { dir: address, target: compile.target }
      const { compiled, pass } = yield* prepareLive({
        folder: yield* readFolder(dir, compile),
        // The body reaches the journal only when it is asked for.
        flags: { ...compile, target, debug: options.body ? "full" : "headers" },
        engineFile: options.engineFile,
        yes: options.yes,
        secretsFile: options.secretsFile,
        secretSources: options.secretSources,
        secretData: options.secretData,
        caCert: options.caCert,
        ...(step === undefined ? {} : { shape: (plan) => onlyStep(plan, step) }),
      })
      const { journal, signalled, error } = yield* pass
      const answered = pingOf(journal)
      if (answered === undefined) {
        console.error(`engine: ${error ?? "it sent no request"}`)
        return yield* endWith({ reason: signalled ? "interrupted" : "generator_failed" })
      }
      const checked = step !== undefined || options.expect.length > 0
      const { operations, targets, workflows } = compiled.plan
      const origin = targets[operations[0]?.deploymentId ?? workflows[0]?.deploymentId ?? ""]
      const dates =
        answered.ping.reason?.startsWith("certificate: ") !== true || origin === undefined
          ? undefined
          : yield* Effect.promise(() => certificateDates(new URL(origin)))
      const reason = [answered.ping.reason, dates].filter((part) => part !== undefined).join("; ")
      const said = {
        ...answered,
        ping: {
          ...answered.ping,
          ...(options.expect.length === 0 || answered.ping.status === undefined
            ? {}
            : { checks: checksOf(options.expect, answered) }),
          ...(reason === "" ? {} : { reason }),
        },
      }
      addData({ ping: said.ping })
      for (const line of pingLines(said, { body: options.body, checked })) console.log(line)
      if (answered.ping.status === undefined) return yield* endWith({ reason: "target_down" })
      if (checked && answered.failed) yield* endWith({ reason: "gate_failed" })
    })
    yield* Effect.ensuring(
      work,
      Effect.sync(() => rmSync(temporary, { recursive: true, force: true })),
    )
  }),
).pipe(
  Command.withDescription(
    "Send one request from this machine with the load engine and print its status, phases, certificate and cache; no key and no credits. --step sends one step of a LOAD/ folder",
  ),
)
