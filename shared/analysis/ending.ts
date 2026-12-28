// Чем кончился прогон: одна причина, из неё — код возврата CLI, `reason` вердикта и извещения.
import { runFlaw } from "./run-flaw"
import type { Summary } from "./summary"

export const EXIT_CODES = {
  passed: 0,
  no_result: 1,
  no_requests: 1,
  schedule_failed: 1,
  armed_expired: 1,
  usage: 2,
  gate_failed: 3,
  window_closed: 4,
  setup_failed: 5,
  target_down: 6,
  target_not_ready: 6,
  generator_failed: 7,
  refused: 8,
  stopped: 9,
  not_measured: 10,
  interrupted: 130,
} as const

export type ExitReason = keyof typeof EXIT_CODES

/** Чем кончилась команда; `legacy` — прежний код CLI, если он не выводится из причины (cli/exit-codes.ts). */
export type Ending = Readonly<{ reason: ExitReason; legacy?: number }>

export const PASSED: Ending = { reason: "passed" }

/** Прогон кончился из-за обязательного приёмника OTLP: его нет до нагрузки или он пропал по ходу. */
export const exportFailed = (reason: string | undefined): boolean => /^export_(?:unavailable|lost):/u.test(reason ?? "")

/** Что делать, когда прогон кончился из-за приёмника. */
export const EXPORT_ADVICE = "fix the OTLP receiver, or drop telemetry.required to run without it"

/** Почему прогон не измерение; undefined — измерение. */
export function flawReason(summary: Summary): ExitReason | undefined {
  // Прогон без генератора ничего не говорит ни о цели, ни о её setup.
  const flaw = summary.generator_abort !== undefined ? "generator_abort" : runFlaw(summary)
  switch (flaw) {
    case undefined:
      return undefined
    case "generator_abort":
      return exportFailed(summary.generator_abort?.reason) ? "no_result" : "generator_failed"
    case "generator_stop":
    case "lost_region":
      return "generator_failed"
    case "setup_failed":
      return "setup_failed"
    case "target_stop":
      return summary.target_stop?.reason === "not_ready" ? "target_not_ready" : "target_down"
    case "no_requests":
      return "no_requests"
  }
}

/** Чем кончился прогон, который остановил сам сценарий. */
export const scenarioStopReason = ({ verdict }: NonNullable<Summary["scenario_stop"]>): ExitReason =>
  verdict === "fail" ? "gate_failed" : "not_measured"

/** Чем кончился завершённый прогон; `gate` — исход ворот, если они были. */
export function runEnding(
  run: Readonly<{ status: string; summary: Summary | null; error?: string | null }>,
  gate?: Readonly<{ ending: Ending }>,
): Ending {
  if (run.status === "stopped") return { reason: "stopped" }
  const flaw = run.summary === null ? undefined : flawReason(run.summary)
  if (flaw !== undefined) return { reason: flaw, legacy: 1 }
  if (run.error === "armed_expired") return { reason: "armed_expired" }
  if (run.status !== "done") return { reason: "generator_failed" }
  const stop = run.summary?.scenario_stop
  if (stop !== undefined) return { reason: scenarioStopReason(stop), legacy: 1 }
  if ((run.summary?.workflows_dropped ?? []).length > 0) return { reason: "not_measured" }
  return gate?.ending ?? PASSED
}
