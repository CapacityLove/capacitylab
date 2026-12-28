import type { ControlDo } from "../run-limits"

/** Одной строкой, кто и когда менял нагрузку. */
export const controlText = (
  rows: ReadonlyArray<{ readonly at_s: number; readonly command: ControlDo; readonly rate?: number }>,
): string =>
  `The load was changed while it ran: ${rows
    .map(({ at_s, command, rate }) => `${command}${rate === undefined ? "" : ` ${rate}`} at ${at_s} s`)
    .join(", ")}`
