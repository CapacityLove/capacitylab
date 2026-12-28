import { Schema } from "effect"
import { RUN_LIMITS } from "../run-limits"
import { httpHeaderNameSchema } from "./http-header-name"
import { jsonPointerSchema, refusalIssuesSchema } from "./ids"
import { isCorrelationHeader, isTransportHeader } from "./reserved-headers"

/** Secrets one LOAD/ folder may name: the ceiling of a key (shared/run-limits.ts). */
export const ACCOUNT_SECRET_LIMIT = RUN_LIMITS.secrets.ceiling

const accountSecretNamePattern = /^[A-Z][A-Z0-9_]{0,63}$/u

/** The CLI's own variables (its key, the API URL): a LOAD/ folder cannot send them to a target (#271). */
export const RESERVED_SECRET_PREFIX = "CAPACITYLAB_"

export const accountSecretNameSchema = Schema.String.check(
  Schema.makeFilter((value) => accountSecretNamePattern.test(value), {
    message: "Secret names start with A-Z and contain only A-Z, 0-9 and _ (at most 64)",
  }),
  Schema.makeFilter((value) => !value.startsWith(RESERVED_SECRET_PREFIX), {
    message: `Secret names starting with ${RESERVED_SECRET_PREFIX} are the CLI's own (its key and settings) and are never sent to a target: rename the secret`,
  }),
).pipe(Schema.brand("account_secret_name"))
export type AccountSecretName = typeof accountSecretNameSchema.Type

export const SESSION_COOKIE_GUIDANCE =
  'An operation declares no Cookie header: the per-VU cookie jar carries a login step\'s Set-Cookie to the later steps of the business operation, and a step parameter {in: "cookie", name, value} sends one cookie from a secret input or an earlier step output'

const secretHeaderNameSchema = httpHeaderNameSchema.check(
  Schema.makeFilter((value) => {
    if (value.toLowerCase() === "cookie") return SESSION_COOKIE_GUIDANCE
    return (
      !(isTransportHeader(value) || isCorrelationHeader(value)) ||
      "A secret cannot fill a transport, routing, Load Run id or trace-context header"
    )
  }),
)

export const secretRefSchema = Schema.Struct({
  name: accountSecretNameSchema,
  placement: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("header"),
      name: secretHeaderNameSchema,
      prefix: Schema.optionalKey(
        Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(64),
          Schema.makeFilter((value) => !/[\r\n]/u.test(value), {
            message: "A secret prefix cannot contain CR or LF",
          }),
        ),
      ),
    }),
    Schema.Struct({
      kind: Schema.Literal("json_body"),
      pointer: jsonPointerSchema.check(Schema.isMinLength(2)),
    }),
  ]).annotate({
    expected:
      "a whole header value, a whole JSON body string or a form field's whole text value; a secret is never placed in the method, URL, path, query, host, a text body or a file",
  }),
})
export type SecretRef = typeof secretRefSchema.Type

export const secretMissingRefusalSchema = Schema.Struct({
  code: Schema.Literal("secret_missing"),
  names: Schema.NonEmptyArray(accountSecretNameSchema).check(Schema.isUnique()),
})

export const workloadInvalidRefusalSchema = Schema.Struct({
  code: Schema.Literal("workload_invalid"),
  issues: refusalIssuesSchema,
})
export type WorkloadInvalidRefusal = typeof workloadInvalidRefusalSchema.Type
