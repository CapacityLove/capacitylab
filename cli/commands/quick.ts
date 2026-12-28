// `quick` (6.27): прогон одного адреса. Аргументы становятся папкой LOAD/ (временной или --save), дальше — обычный run.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Redacted, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { sha256 } from "../contracts/canonical-json.js"
import { UsageError } from "../errors.js"
import { importResult } from "../import/limits.js"
import { QUICK_PROFILE, quickFolder } from "../import/quick.js"
import { checkOut, writeFolder } from "../import/write.js"
import { parseRegion } from "../region.js"
import { durationOr, parsed, repeated, text, toggle } from "../run-options.js"
import { warning } from "../output.js"
import { PARTIAL_TAG } from "../../shared/run-limits.js"
import { connectionFlags } from "./flags.js"
import { CLI_VERSION } from "../version.js"
import { run } from "./run.js"

const DEFAULT_RPS = 10
const DEFAULT_DURATION_SECONDS = 30
const DEFAULT_STATUS = 200

const status = (raw: string): Result.Result<number, string> =>
  /^[1-5]\d\d$/u.test(raw) ? Result.succeed(Number(raw)) : Result.fail("one HTTP status, e.g. 200")

/** Метка: сервис сравнивает такой прогон только с тем же запросом и эталоном не закрепляет. */
const quickTag = (parts: unknown) => `${PARTIAL_TAG}quick-${sha256(parts).replace("sha256:", "").slice(0, 16)}`

export const quick = Command.make(
  "quick",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("The address to load, e.g. https://shop.example.com/api/items"),
    ),
    method: text("request", "<method>", "HTTP method (default: GET, POST with a body)").pipe(Flag.withAlias("X")),
    header: repeated(
      "header",
      "<'Name: value'>",
      "A header; repeatable. A credential goes by name in single quotes, -H 'Authorization: Bearer $API_TOKEN': the value comes from --secrets-file or the environment",
    ).pipe(Flag.withAlias("H")),
    json: text("json-body", "<json>", "A JSON body; a string that is a whole '$NAME' is a secret"),
    data: text("data", "<text>", "A body as a form (a=1&b=2), or of the type given by -H 'Content-Type: …'"),
    expectStatus: parsed(
      "expect-status",
      "<status>",
      `The status of a good answer (default: ${DEFAULT_STATUS})`,
      status,
    ),
    rps: Flag.Finite("rps").pipe(
      Flag.withMetavar("<n>"),
      Flag.withDescription(`Requests per second (default: ${DEFAULT_RPS})`),
      Flag.filter(
        (value) => value >= 0.001,
        () => "a rate of at least 0.001",
      ),
      Flag.withDefault(DEFAULT_RPS),
    ),
    duration: durationOr("duration", `How long (default: ${DEFAULT_DURATION_SECONDS}s)`, DEFAULT_DURATION_SECONDS),
    region: parsed(
      "region",
      "<code>",
      "Where the load comes from, e.g. fra (a key with static egress has a default)",
      parseRegion,
    ),
    save: text("save", "<LOAD/>", "Keep the scenario in this new folder: the next runs go with `run`"),
    idempotencyKey: text("idempotency-key", "<k>", "Idempotency-Key header (default: a random UUID)"),
    maxPrice: text(
      "max-price",
      "<credits>",
      "Refuse the run, before anything is charged, if it costs more: credits (10) or dollars (0.5usd)",
    ),
    detach: toggle("detach", "Submit the run and exit"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* (options) {
    const { save, rps } = options
    const attempt = <A>(run: () => A) =>
      Effect.mapError(
        Effect.suspend(() => Effect.fromResult(importResult(run))),
        ({ code, message }) => new UsageError({ code, message: `${code}: ${message}` }),
      )
    if (Math.abs(rps * 1000 - Math.round(rps * 1000)) > 1e-6)
      return yield* new UsageError({ message: "--rps: at most three digits after the point" })
    const built = yield* attempt(() => {
      if (save !== undefined) checkOut(save, "new")
      return quickFolder({
        url: options.url,
        headers: options.header,
        expectStatus: options.expectStatus ?? DEFAULT_STATUS,
        rps,
        durationSeconds: options.duration,
        ...(options.method === undefined ? {} : { method: options.method }),
        ...(options.json === undefined ? {} : { json: options.json }),
        ...(options.data === undefined ? {} : { data: options.data }),
      })
    })
    const temporary = save === undefined ? mkdtempSync(join(tmpdir(), "capacitylab-quick-")) : undefined
    const dir = save ?? join(temporary!, "LOAD")
    const start = Effect.gen(function* () {
      const checked = yield* attempt(() => writeFolder(dir, built.files, "new"))
      if (checked.problem !== undefined) return yield* new UsageError({ message: checked.problem })
      if (built.method === "GET")
        console.error(
          `cached_url: ${warning("cached_url", "every request asks for the same address, so a cache or a CDN may answer instead of the service: compare with a scenario over many addresses")}`,
        )
      if (save !== undefined)
        console.log(
          `Saved: ${save}; the same run: capacitylab-load run ${save} --target ${built.origin} --profile ${QUICK_PROFILE}${options.region === undefined ? "" : ` --region ${options.region}`}`,
        )
      // Тот же `run`: допуск хоста, цена и отчёт у него свои.
      const { apiKey, apiUrl, secretsFile } = options.connection
      yield* Command.runWith(run, { version: CLI_VERSION })([
        dir,
        ...["--target", built.origin, "--profile", QUICK_PROFILE, "--shown-as", save ?? "./LOAD"],
        ...["--tag", "quick", "--tag", quickTag([built.method, options.url])],
        ...(options.region === undefined ? [] : ["--region", options.region]),
        ...(options.idempotencyKey === undefined ? [] : ["--idempotency-key", options.idempotencyKey]),
        ...(options.maxPrice === undefined ? [] : ["--max-price", options.maxPrice]),
        ...(options.detach ? ["--detach"] : []),
        ...(apiUrl === undefined ? [] : ["--api-url", apiUrl]),
        ...(apiKey === undefined ? [] : ["--api-key", Redacted.value(apiKey)]),
        ...(secretsFile === undefined ? [] : ["--secrets-file", secretsFile]),
      ])
    })
    yield* temporary === undefined
      ? start
      : Effect.ensuring(
          start,
          Effect.sync(() => rmSync(temporary, { recursive: true, force: true })),
        )
  }),
).pipe(
  Command.withDescription(
    "Run one address in CapacityLab Cloud without a LOAD/ folder: requests per second, a duration, headers and a body; --save keeps the scenario",
  ),
)
