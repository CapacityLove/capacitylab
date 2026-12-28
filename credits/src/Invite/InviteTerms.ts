import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { InviteId } from "./Invite.id.ts"

/** What an invite gives an account: its credits, and limits the account is raised to. */
export const InviteTerms = Schema.Struct({
  inviteId: InviteId,
  label: Schema.String,
  maxRps: Schema.Int,
  maxDurationS: Schema.Int,
  maxConcurrentRuns: Schema.Int,
  credits: Credits,
  maxUses: Schema.Int,
  /** Epoch milliseconds; `null` never expires. */
  expiresAt: Schema.NullOr(Schema.Int),
})
export type InviteTerms = typeof InviteTerms.Type

/**
 * The terms out of a command, an event or a state, without the tag, key or anything else. Field by field, not
 * `Struct.pick`: the prover reads only fields it sees. The return type is the schema's, so a field missed or
 * added here does not typecheck.
 */
export const termsOf = (from: InviteTerms): InviteTerms => ({
  inviteId: from.inviteId,
  label: from.label,
  maxRps: from.maxRps,
  maxDurationS: from.maxDurationS,
  maxConcurrentRuns: from.maxConcurrentRuns,
  credits: from.credits,
  maxUses: from.maxUses,
  expiresAt: from.expiresAt,
})
