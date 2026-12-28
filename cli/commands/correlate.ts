// `correlate` (6.14): два одиночных прохода папки и связи «ответ → запрос», которых в ней ещё нет.
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { Effect, Result } from "effect"
import { Command } from "effect/cli"
import { parse } from "yaml"
import { FileWriteError, UsageError } from "../errors.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { answersOf, relink, unreadSecrets, withLinks, type Suggestion } from "../import/relink.js"
import { LIVE_DEADLINE_MS } from "../live-check.js"
import { LIVE_REQUESTS } from "../live-limit.js"
import { addData, endWith } from "../output.js"
import { compileFlags, existingFile, secretDataFlag, secretSources, toggle } from "../run-options.js"
import { connectionFlags, loadDir } from "./flags.js"
import { prepareLive, readFolder } from "./folder.js"

const line = ({ name, from, to, confidence, why }: Suggestion) =>
  `${confidence === "sure" ? "sure    " : "question"} ${from.step}: ${from.selector} → ${to.map(({ step, place }) => `${step} ${place}`).join(", ")}  (${name}; ${why})`

export const correlateCommand = Command.make(
  "correlate",
  {
    dir: loadDir,
    apply: toggle("apply", "Write the sure links into the scenario; without it nothing is changed"),
    engineFile: existingFile("engine-file", "<path>", "The engine binary instead of the downloaded one"),
    yes: toggle("yes", "Download the engine without asking"),
    caCert: existingFile("ca-cert", "<path>", "Root CA PEM bundle, trusted on top of the system roots"),
    secretSources,
    secretData: secretDataFlag,
    compile: compileFlags,
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({
    dir,
    apply,
    engineFile,
    yes,
    caCert,
    secretSources: sources,
    secretData,
    compile,
    connection,
  }) {
    const whole = yield* readFolder(dir, compile)
    const { folder, pass } = yield* prepareLive({
      folder: whole,
      flags: { ...compile, debug: "full" },
      engineFile,
      yes,
      secretsFile: connection.secretsFile,
      secretSources: sources,
      secretData,
      caCert,
      requests: LIVE_REQUESTS / 2,
    })
    const passes = [yield* pass, yield* pass] as const
    const failed = passes.find(({ error, signalled }) => error !== undefined || signalled)
    if (failed?.error !== undefined) console.error(`engine: ${failed.error}`)
    const [first, second] = [answersOf(passes[0].journal), answersOf(passes[1].journal)]
    if (first.size === 0) return yield* endWith({ reason: failed === undefined ? "target_down" : "generator_failed" })
    const limit = passes.find((done) => done.limit !== undefined)?.limit
    const late = passes.some(({ timedOut }) => timedOut)
    if (limit !== undefined || late) {
      console.error(limit ?? `The pass was stopped after ${LIVE_DEADLINE_MS / 1000} s`)
      return yield* endWith({ reason: "gate_failed" })
    }

    if (typeof folder.manifest.arazzo !== "string")
      return yield* new UsageError({ message: "correlate writes into one scenario file: this folder has several" })
    const path = join(resolve(dir), folder.manifest.arazzo)
    const text = readFileSync(path, "utf8")
    const links = relink(parse(text), [first, second])
    const sure = links.filter(({ confidence }) => confidence === "sure")
    addData({ correlations: links.map(({ edit: _edit, ...link }) => link), applied: apply ? sure.length : 0 })
    for (const link of links) console.log(line(link))
    if (links.length === 0) console.log("no link is missing: no request sends a value that an earlier answer renews")
    if (sure.length === 0) return
    if (!apply) return console.log(`nothing is changed: --apply writes ${sure.length} of them into ${path}`)

    writeFileSync(path, withLinks(text, links))
    const checked = readLoadFolder(dir)
    if (Result.isFailure(checked)) {
      const restored = Result.try(() => writeFileSync(path, text))
      return yield* Result.isFailure(restored)
        ? new FileWriteError({ message: `Could not restore ${path}` })
        : new UsageError({
            message: `correlate_refused: the scenario with these links does not pass check, so the file is as it was: ${formatLoadFolderRefusal(checked.failure)}`,
          })
    }
    const unread = unreadSecrets(parse(readFileSync(path, "utf8")))
    if (unread.length > 0)
      console.log(
        `no step reads these secrets any more, delete them from README.md and the scenario: ${unread.join(", ")}`,
      )
    console.log(
      `${sure.length} written into ${path}: capacitylab-load check ${dir} --live shows the pass; the steps behind a refused one are found by the next correlate`,
    )
  }),
).pipe(
  Command.withDescription(
    "Run every workflow twice by one user from this machine and find the values that a request must take from an earlier answer: CSRF fields, tokens, ids. Needs --target, no key and no credits",
  ),
)
