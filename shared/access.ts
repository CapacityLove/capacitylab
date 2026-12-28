// The port to the access part of the credits model (openspec/changes/keys-in-model): accounts, their access keys and
// sign-in users. The edge sends hashes and hints, never a secret; the model seals the person's text it is given.
import { Schema } from "effect"
import { KeyId, modelCall } from "./credits"

/** An access key (`access_keys.id`, `ak_…`). */
export const AccessKeyId = Schema.String.pipe(Schema.brand("AccessKeyId"))
export type AccessKeyId = typeof AccessKeyId.Type

/** The limits of an account's runs and its flags. */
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

/** A key made with a new account: its id, its secret's SHA-256 and hint, its scopes (JSON) and label. */
export const NewAccessKey = Schema.Struct({
  id: AccessKeyId,
  keyHash: Schema.String,
  hint: Schema.NullOr(Schema.String),
  scopes: Schema.String,
  label: Schema.String,
})
export type NewAccessKey = typeof NewAccessKey.Type

/**
 * Who sends (`operator`, `cabinet`, `invite`, `cli-login`, or the calling `ak_…`), when, and the request: a repeat of
 * one request is one command, a new request a new one.
 */
const Sent = { at: Schema.Int, by: Schema.String, requestId: Schema.String }

/** A `keys` row's columns the model holds. */
export const AccountRow = Schema.Struct({
  label: Schema.String,
  email: Schema.NullOr(Schema.String),
  clerkUserId: Schema.NullOr(Schema.String),
  allowedHosts: Schema.String,
  ...AccessTerms.fields,
  createdAt: Schema.Int,
  revokedAt: Schema.NullOr(Schema.Int),
  keyHint: Schema.NullOr(Schema.String),
})
export type AccountRow = typeof AccountRow.Type

/** What a key may spend (credits of one run, of a UTC day, of a UTC month) and load; `null` is the account's own limit. */
export const KeyLimitsInput = Schema.Struct({
  run: Schema.NullOr(Schema.Int),
  day: Schema.NullOr(Schema.Int),
  month: Schema.NullOr(Schema.Int),
  maxRps: Schema.NullOr(Schema.Int),
  /** The canonical JSON of the list of hosts. */
  hosts: Schema.NullOr(Schema.String),
})
export type KeyLimitsInput = typeof KeyLimitsInput.Type

/** An `access_keys` row's columns the model holds. */
export const AccessKeyRow = Schema.Struct({
  accountId: KeyId,
  keyHash: Schema.String,
  keyHint: Schema.NullOr(Schema.String),
  label: Schema.String,
  scopes: Schema.String,
  isMain: Schema.Boolean,
  expiresAt: Schema.NullOr(Schema.Int),
  revokedAt: Schema.NullOr(Schema.Int),
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
})
export type AccessKeyRow = typeof AccessKeyRow.Type

export const AccessRequest = Schema.Union([
  Schema.TaggedStruct("OpenAccount", {
    keyId: KeyId,
    main: NewAccessKey,
    guest: Schema.NullOr(NewAccessKey),
    terms: AccessTerms,
    hosts: Schema.String,
    label: Schema.String,
    email: Schema.NullOr(Schema.String),
    clerkUserId: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  Schema.TaggedStruct("BindGuest", {
    keyId: KeyId,
    guestKeyId: AccessKeyId,
    clerkUserId: Schema.String,
    label: Schema.String,
    email: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  Schema.TaggedStruct("IssueAccessKey", {
    keyId: KeyId,
    accessKeyId: AccessKeyId,
    scopes: Schema.String,
    expiresAt: Schema.NullOr(Schema.Int),
    label: Schema.String,
    keyHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  /** A key expired by `at` leaves its account's count; the edge sends it for expired rows when an issue meets the limit. */
  Schema.TaggedStruct("LapseAccessKey", { keyId: KeyId, accessKeyId: AccessKeyId, ...Sent }),
  Schema.TaggedStruct("RotateAccessKey", {
    keyId: KeyId,
    accessKeyId: AccessKeyId,
    keyHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  Schema.TaggedStruct("RevokeAccessKey", { keyId: KeyId, accessKeyId: AccessKeyId, ...Sent }),
  Schema.TaggedStruct("ExtendAccessKey", {
    keyId: KeyId,
    accessKeyId: AccessKeyId,
    expiresAt: Schema.NullOr(Schema.Int),
    ...Sent,
  }),
  Schema.TaggedStruct("RestoreMain", {
    keyId: KeyId,
    accessKeyId: AccessKeyId,
    keyHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  Schema.TaggedStruct("SetTerms", { keyId: KeyId, terms: AccessTerms, ...Sent }),
  Schema.TaggedStruct("SetHosts", { keyId: KeyId, hosts: Schema.String, ...Sent }),
  /** `from`: the user the account has now, as `keys.clerk_user_id` shows it; `to`: the new one, or none. */
  Schema.TaggedStruct("Relink", {
    keyId: KeyId,
    from: Schema.NullOr(Schema.String),
    to: Schema.NullOr(Schema.String),
    ...Sent,
  }),
  Schema.TaggedStruct("RevokeAccount", { keyId: KeyId, ...Sent }),
  Schema.TaggedStruct("CloseAccount", { keyId: KeyId, clerkUserId: Schema.NullOr(Schema.String), ...Sent }),
  /** The limits of a key, new or old: a new key's come before the key itself. */
  Schema.TaggedStruct("SetKeyLimits", {
    keyId: KeyId,
    accessKeyId: AccessKeyId,
    limits: KeyLimitsInput,
    ...Sent,
  }),
  /** The operator's repair: the account's row and its keys' rows written again from the model. */
  Schema.TaggedStruct("RestateAccount", {
    keyId: KeyId,
    accessKeyIds: Schema.Array(AccessKeyId),
    at: Schema.Int,
    by: Schema.String,
  }),
  /** The check of a row against the model (`op customers:check`). */
  Schema.TaggedStruct("AccountCheck", { keyId: KeyId, row: AccountRow, unrevoked: Schema.Int, unexpired: Schema.Int }),
  Schema.TaggedStruct("KeyCheck", { accessKeyId: AccessKeyId, row: AccessKeyRow, at: Schema.Int }),
])
export type AccessRequest = typeof AccessRequest.Type

/** Why the model would not: each a rule of the account or a read the edge must make again. */
export const AccessRefusal = Schema.Literals([
  "NotCarried",
  "AccountRevoked",
  "TooManyKeys",
  "KeyRevoked",
  "KeyExpired",
  "StaleKeys",
  "StaleLink",
  "NotBindable",
  "UserLinked",
  "BadTerms",
])
export type AccessRefusal = typeof AccessRefusal.Type

/** Done once the rows show it; refused with the reason (and, for `UserLinked`, the account that has the user). */
export const AccessResult = Schema.Union([
  Schema.TaggedStruct("Done", {}),
  Schema.TaggedStruct("Refused", { reason: AccessRefusal, accountId: Schema.NullOr(KeyId) }),
])
export type AccessResult = typeof AccessResult.Type

export const CheckResult = Schema.Struct({ differences: Schema.Array(Schema.String) })

type Input<T extends AccessRequest["_tag"]> = Omit<Extract<AccessRequest, { _tag: T }>, "_tag">

/** How the edge changes accounts and keys through the model. Throws `CreditsUnavailable` when the model did not answer. */
export interface AccessPort {
  readonly send: (
    request: Exclude<AccessRequest, { readonly _tag: "AccountCheck" | "KeyCheck" }>,
  ) => Promise<AccessResult>
  readonly accountCheck: (input: Input<"AccountCheck">) => Promise<ReadonlyArray<string>>
  readonly keyCheck: (input: Input<"KeyCheck">) => Promise<ReadonlyArray<string>>
}

/** A port over the model's internal HTTP, as `creditsPort`. */
export function accessPort(send: (body: string) => Promise<Response>): AccessPort {
  const call = modelCall(AccessRequest, send)
  return {
    send: (request) => call(request, AccessResult),
    accountCheck: async (input) => (await call({ _tag: "AccountCheck", ...input }, CheckResult)).differences,
    keyCheck: async (input) => (await call({ _tag: "KeyCheck", ...input }, CheckResult)).differences,
  }
}
