/** The schedule's times, in milliseconds: the model judges them, the edge's cron only asks. */

/** After its start a schedule may be launched this long: a busy slot or a closed window is tried again until then. */
export const SCHEDULE_WINDOW_MS = 60 * 60_000
/** A launch not finished this long after its claim was cut off: another caller may take it. */
export const CLAIM_STUCK_MS = 5 * 60_000
/** The edge's cron runs once a minute: the next try comes no earlier. */
export const TICK_MS = 60_000
/** A program is a search and at most this many steps after it. */
export const MAX_STEPS = 2
