import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { Customer } from "./Customer.aggregate.ts"
import { CLOSED_LABEL } from "./CustomerStore.ts"
import { Personal } from "./Personal.ts"

const Nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema)

/** A `keys` row as D1 holds it, with the counts of its account's unrevoked key rows: what `op customers:check` sends. */
export const AccountRowInput = Schema.Struct({
  label: Schema.String,
  email: Nullable(Schema.String),
  clerkUserId: Nullable(Schema.String),
  allowedHosts: Schema.String,
  maxRps: Schema.Int,
  maxDurationS: Schema.Int,
  maxConcurrentRuns: Schema.Int,
  maxRequestBytes: Schema.Int,
  maxWorkflows: Schema.Int,
  maxSecrets: Schema.Int,
  staticEgress: Schema.Boolean,
  privateReports: Schema.Boolean,
  createdAt: Schema.Int,
  revokedAt: Nullable(Schema.Int),
  keyHint: Nullable(Schema.String),
  /** Unrevoked key rows of the account, and those of them not expired at the check. */
  unrevoked: Schema.Int,
  unexpired: Schema.Int,
})

/** An `access_keys` row as D1 holds it, and the moment of the check. */
export const KeyRowInput = Schema.Struct({
  accountId: Schema.String,
  keyHash: Schema.String,
  keyHint: Nullable(Schema.String),
  label: Schema.String,
  scopes: Schema.String,
  isMain: Schema.Boolean,
  expiresAt: Nullable(Schema.Int),
  revokedAt: Nullable(Schema.Int),
  createdBy: Nullable(Schema.String),
  createdAt: Schema.Int,
  at: Schema.Int,
})

/** What differs between a row and the model, by column; empty when they agree. No value of a secret is named. */
const Differences = Schema.Array(Schema.String)

const differ = (out: Array<string>, column: string, row: unknown, model: unknown) => {
  if (row !== model) out.push(`${column}: row ${JSON.stringify(row)}, model ${JSON.stringify(model)}`)
}

/** An account's row against the model, for `op customers:check`. */
export class AccountCheck extends Domain.Query("AccountCheck", {
  input: { accountId: AccountId, row: AccountRowInput },
  success: Differences,
}) {}

export const AccountCheckLive = AccountCheck.toLayer(
  Effect.gen(function* () {
    const customers = yield* Customer
    const vault = yield* Domain.Vault
    const open = (value: Personal | null) =>
      value === null
        ? Effect.succeed(null)
        : vault.open(Personal, value).pipe(Effect.map(Option.getOrNull), Effect.orDie)
    return Effect.fn("AccountCheck")(function* ({ accountId, row }) {
      const customer = yield* customers.get(Customer.ref(accountId))
      if (customer._tag === "None") return ["missing in the model"]
      const out: Array<string> = []
      const closed = customer._tag === "Revoked" && customer.closed
      // A closed account's key is shredded: what was sealed for it opens no more.
      if (closed && (yield* open(customer.label)) !== null)
        out.push("forgetting: the closed account's label still opens")
      differ(out, "revoked_at", row.revokedAt, customer._tag === "Revoked" ? customer.at : null)
      differ(out, "label", row.label, closed ? CLOSED_LABEL : yield* open(customer.label))
      differ(out, "email", row.email, yield* open(customer.email))
      differ(out, "clerk_user_id", row.clerkUserId, customer.clerk === null ? null : yield* open(customer.clerk.id))
      differ(out, "allowed_hosts", row.allowedHosts, customer.hosts)
      differ(out, "max_rps", row.maxRps, customer.terms.maxRps)
      differ(out, "max_duration_s", row.maxDurationS, customer.terms.maxDurationS)
      differ(out, "max_concurrent_runs", row.maxConcurrentRuns, customer.terms.maxConcurrentRuns)
      differ(out, "max_request_bytes", row.maxRequestBytes, customer.terms.maxRequestBytes)
      differ(out, "max_workflows", row.maxWorkflows, customer.terms.maxWorkflows)
      differ(out, "max_secrets", row.maxSecrets, customer.terms.maxSecrets)
      differ(out, "static_egress", row.staticEgress, customer.terms.staticEgress)
      differ(out, "private_reports", row.privateReports, customer.terms.privateReports)
      differ(out, "created_at", row.createdAt, customer.createdAt)
      differ(out, "key_hint", row.keyHint, customer.mainHint)
      // Held keys are the live ones: every unexpired unrevoked row, and expired ones not yet lapsed.
      if (!closed && (customer.held < row.unexpired || customer.held > row.unrevoked)) {
        out.push(`held: model ${customer.held}, rows unrevoked ${row.unrevoked}, unexpired ${row.unexpired}`)
      }
      return out
    })
  }),
)

/** A key's row against the model, for `op customers:check`. */
export class KeyCheck extends Domain.Query("KeyCheck", {
  input: { keyId: AccessKeyId, row: KeyRowInput },
  success: Differences,
}) {}

export const KeyCheckLive = KeyCheck.toLayer(
  Effect.gen(function* () {
    const keys = yield* AccessKey
    const customers = yield* Customer
    return Effect.fn("KeyCheck")(function* ({ keyId, row }) {
      const key = yield* keys.get(AccessKey.ref(keyId))
      if (key._tag === "None") return ["missing in the model"]
      const account = yield* customers.get(Customer.ref(key.accountId))
      // A closed account's keys are revoked rows without a hint; the model leaves them as they were.
      const closed = account._tag === "Revoked" && account.closed
      const out: Array<string> = []
      differ(out, "key_id", row.accountId, key.accountId)
      differ(out, "is_main", row.isMain, key.main)
      differ(out, "label", row.label, key.label)
      differ(out, "scopes", row.scopes, key.scopes)
      differ(out, "created_by", row.createdBy, key.createdBy)
      differ(out, "created_at", row.createdAt, key.createdAt)
      differ(out, "expires_at", row.expiresAt, key.expiresAt)
      if (row.keyHash !== key.secretHash) out.push("key_hash: differs")
      if (closed) {
        if (row.revokedAt === null) out.push("revoked_at: a closed account's key row is not revoked")
        differ(out, "key_hint", row.keyHint, null)
        return out
      }
      differ(out, "key_hint", row.keyHint, key.hint)
      differ(out, "revoked_at", row.revokedAt, key._tag === "Revoked" ? key.at : null)
      const expired = row.expiresAt !== null && row.expiresAt <= row.at
      if (key._tag === "Lapsed" && !expired) out.push("state: model lapsed, row not expired")
      return out
    })
  }),
)
