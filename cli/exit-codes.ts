// The exit codes of both CLIs (1.57): one table. A command ends with a reason, and its code, `--json` and the CI outputs
// all follow from that one value.
import { EXIT_CODES, type Ending, type ExitReason } from "../shared/analysis/ending.js"

export { EXIT_CODES, PASSED, type Ending, type ExitReason } from "../shared/analysis/ending.js"

/** Before 1.57 every reason without a code of its own was 1. */
const legacyCodeOf = (reason: ExitReason): number => {
  const code = EXIT_CODES[reason]
  return code > EXIT_CODES.window_closed && code !== EXIT_CODES.interrupted ? 1 : code
}

export const exitCodeOfEnding = (ending: Ending, legacy: boolean): number =>
  legacy ? (ending.legacy ?? legacyCodeOf(ending.reason)) : EXIT_CODES[ending.reason]

const MEANINGS: ReadonlyArray<readonly [reasons: readonly ExitReason[], meaning: string]> = [
  [["passed"], "the run took place and passed its gate, if it had one"],
  [
    ["no_result", "no_requests", "schedule_failed", "armed_expired"],
    "there is no result, and the cause is none of those below",
  ],
  [["usage"], "wrong flags or a wrong LOAD/ folder"],
  [["gate_failed"], "the target did not hold a condition"],
  [["window_closed"], "the test window of the target host is closed; the run did not start"],
  [["setup_failed"], "the scenario's setup failed; there was no load"],
  [
    ["target_down", "target_not_ready"],
    "the target does not answer, shows a certificate of another name or never got ready",
  ],
  [["generator_failed"], "the generator, its region or the service failed, or the load was not delivered"],
  [["refused"], "the service refused: the key, credits, the right to the target or a limit"],
  [["stopped"], "a person stopped the run (the cabinet, the API or `stop`)"],
  [["not_measured"], "the run took place but cannot be judged: too few answers or no data"],
  [["interrupted"], "Ctrl+C or SIGTERM ended this command"],
]

/** `help exit-codes`. */
export function exitCodesTable(): string {
  const rows = MEANINGS.map(([reasons, meaning]) => [String(EXIT_CODES[reasons[0]!]), reasons.join(", "), meaning])
  const widths = [0, 1].map((column) => Math.max(...rows.map((row) => row[column]!.length)))
  return [
    ...rows.map(
      ([code, reasons, meaning]) => `${code!.padStart(widths[0]!)}  ${reasons!.padEnd(widths[1]!)}  ${meaning}`,
    ),
    "",
    "Several causes at once: the first of interrupted, refused, generator_failed, setup_failed, target_down, not_measured, gate_failed.",
    "Treat a code you do not know as a failure. --legacy-exit-codes returns the codes used before (1 for 5 to 10); it goes away after two releases.",
  ].join("\n")
}
