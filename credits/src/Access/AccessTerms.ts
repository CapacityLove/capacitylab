import * as Schema from "effect/Schema"

/**
 * What an account may run: the limits of its runs and its flags. Every limit is at least 1; the service's ceilings are
 * the edge's to check before a command.
 */
export const AccessTerms = Schema.Struct({
  maxRps: Schema.Int,
  maxDurationS: Schema.Int,
  maxConcurrentRuns: Schema.Int,
  maxRequestBytes: Schema.Int,
  maxWorkflows: Schema.Int,
  maxSecrets: Schema.Int,
  staticEgress: Schema.Boolean,
  privateReports: Schema.Boolean,
})
export type AccessTerms = typeof AccessTerms.Type

/** Every limit at least 1. Field by field: the prover reads only fields it sees. */
export const termsValid = (terms: AccessTerms): boolean =>
  terms.maxRps >= 1 &&
  terms.maxDurationS >= 1 &&
  terms.maxConcurrentRuns >= 1 &&
  terms.maxRequestBytes >= 1 &&
  terms.maxWorkflows >= 1 &&
  terms.maxSecrets >= 1

/** The same terms, field by field. */
export const sameTerms = (a: AccessTerms, b: AccessTerms): boolean =>
  a.maxRps === b.maxRps &&
  a.maxDurationS === b.maxDurationS &&
  a.maxConcurrentRuns === b.maxConcurrentRuns &&
  a.maxRequestBytes === b.maxRequestBytes &&
  a.maxWorkflows === b.maxWorkflows &&
  a.maxSecrets === b.maxSecrets &&
  a.staticEgress === b.staticEgress &&
  a.privateReports === b.privateReports

/** At most this many live keys an account holds: `Issuing` refuses the next. */
export const MAX_LIVE_KEYS = 20
