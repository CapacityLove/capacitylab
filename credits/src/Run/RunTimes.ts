/** The run's deadlines, in milliseconds: the model judges them, the edge's cron only asks. */

/** A run whose load was never allowed is given up this long after its launch. */
export const START_GRACE_MS = 120_000
/** A coordinated run stops taking claims this long before its common start. */
export const CLAIM_CLOSE_MS = 5_000
/** A run whose load was allowed has its plan's length and this much more to send its result. */
export const FINISH_GRACE_MS = 120_000
/** How long the started iterations may run after a stop that names no grace. */
export const STOP_GRACE_MS = 2_000
/**
 * After a stop is asked, the run has this long to send its result before it is closed without one; a grace longer than
 * STOP_GRACE_MS adds the difference (`stopResultMs`).
 */
export const STOP_RESULT_MS = 25_000
/** A minute, the unit of the charge. */
export const MINUTE_MS = 60_000
