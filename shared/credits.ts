// The port to the credits model (openspec/changes/archive/2026-12-19-account-domain): what the edge Worker sends over the `CREDITS`
// service binding, and what the model's Worker answers.
import { Result, Schema } from "effect"

const Credits = Schema.Int

/** The account key whose ledger a command changes (`keys.id`); a brand, so it cannot be passed where a run id goes. */
export const KeyId = Schema.String.pipe(Schema.brand("KeyId"))
export type KeyId = typeof KeyId.Type
/** The run a charge or refund is for (`runs.id`). */
export const RunId = Schema.String.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type

export const GrantKind = Schema.Literals(["grant", "compensation"])
/**
 * Why a run is closed; the model picks the outcome, the error and the charge from it. Each closer has its own receipt,
 * so a closer that lost is told it did not close.
 */
export const ClosePath = Schema.Literals([
  "result",
  "no_result",
  "setup",
  "stop",
  "launch",
  "key_revoked",
  "barrier",
  "expired",
  "reconcile",
])
export type ClosePath = typeof ClosePath.Type

/** An invite (`invites.id`, `inv_…`); its credits are granted for the reason `invite:<invite_id>`. */
export const InviteId = Schema.String.pipe(Schema.brand("InviteId"))
export type InviteId = typeof InviteId.Type
/** An invite link's key: the SHA-256 of its token. */
export const InviteKey = Schema.String.pipe(Schema.brand("InviteKey"))
export type InviteKey = typeof InviteKey.Type
/** SHA-256 of an email, trimmed and lower-cased (`emailKeyOf`): an invite is bound to it (#256). */
export const EmailKey = Schema.String.pipe(Schema.brand("EmailKey"))
export type EmailKey = typeof EmailKey.Type

/** The key of an email: SHA-256 hex of the address, trimmed and lower-cased. */
export const emailKeyOf = async (email: string): Promise<EmailKey> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()))
  return EmailKey.make([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""))
}

/** What an invite gives an account: credits, and the limits the account is raised to. */
const InviteTerms = {
  inviteId: InviteId,
  label: Schema.String,
  maxRps: Schema.Int,
  maxDurationS: Schema.Int,
  maxConcurrentRuns: Schema.Int,
  credits: Credits,
  maxUses: Schema.Int,
  expiresAt: Schema.NullOr(Schema.Int),
}

export const CreditsRequest = Schema.Union([
  Schema.TaggedStruct("Grant", {
    keyId: KeyId,
    ref: Schema.String,
    amount: Credits,
    kind: GrantKind,
    note: Schema.NullOr(Schema.String),
  }),
  /** Refunds of a purchase granted for `ref` cover `total` of its credits so far. */
  Schema.TaggedStruct("ReturnPurchase", { keyId: KeyId, ref: Schema.String, total: Credits }),
  Schema.TaggedStruct("Balance", { keyId: KeyId }),
  Schema.TaggedStruct("IssueInvite", {
    key: InviteKey,
    ...InviteTerms,
    emailKey: Schema.NullOr(EmailKey),
    at: Schema.Int,
  }),
  Schema.TaggedStruct("RevokeInvite", { key: InviteKey, at: Schema.Int }),
  Schema.TaggedStruct("ClaimInvite", {
    key: InviteKey,
    keyId: KeyId,
    at: Schema.Int,
    emailKey: Schema.NullOr(EmailKey),
  }),
  Schema.TaggedStruct("InviteCard", { key: InviteKey }),
  Schema.TaggedStruct("Launch", {
    keyId: KeyId,
    runId: RunId,
    /** The access key that launches: the run counts in its day and month. `null`: a session, no key limits.
     * Left out by an edge older than the limits. */
    accessKeyId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    price: Credits,
    parts: Schema.Int,
    /** The plan: its minutes and the parts' credits a minute together (`price = minutes × rate`). */
    minutes: Schema.Int,
    rate: Schema.Int,
    coordinated: Schema.Boolean,
    /** The last moment a part may take its job, and the plan's length. */
    claimUntil: Schema.Int,
    runMs: Schema.Int,
    /** How long the ready machines may wait for the client's start; missing — they do not. */
    waitMs: Schema.optionalKey(Schema.Int),
    at: Schema.Int,
  }),
  Schema.TaggedStruct("AbandonLaunch", { runId: RunId, at: Schema.Int }),
  Schema.TaggedStruct("CloseRun", {
    keyId: KeyId,
    runId: RunId,
    /** A repeat of the same path at the same moment is the same close. */
    path: ClosePath,
    at: Schema.Int,
    /** After the error's code: the region and Fly's reason, the regions missing at the barrier. */
    detail: Schema.NullOr(Schema.String),
  }),
  /** `by` — this call: the job goes to the call whose claim took the part. */
  Schema.TaggedStruct("ClaimPart", {
    runId: RunId,
    part: Schema.Int,
    rate: Schema.Int,
    at: Schema.Int,
    by: Schema.String,
  }),
  /** `rate` — the part's credits a minute, as it claimed. */
  Schema.TaggedStruct("EndPart", {
    runId: RunId,
    part: Schema.Int,
    rate: Schema.Int,
    outcome: Schema.Literals(["done", "lost"]),
    at: Schema.Int,
  }),
  /** The machines of an armed run are ready: its wait for the client's start begins, and its minutes count. */
  Schema.TaggedStruct("AwaitStart", { runId: RunId, at: Schema.Int }),
  Schema.TaggedStruct("StartRun", { runId: RunId, t0: Schema.Int }),
  Schema.TaggedStruct("RequestStop", { runId: RunId, at: Schema.Int, graceMs: Schema.optionalKey(Schema.Int) }),
  /** `accessKeyId` and `launchedAt` as the launch had them: whose day and month the refund frees. */
  Schema.TaggedStruct("ConfirmMachinesGone", {
    keyId: KeyId,
    runId: RunId,
    by: Schema.Literals(["fly", "operator"]),
    accessKeyId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    launchedAt: Schema.optionalKey(Schema.Int),
  }),
  /** `ref` — the operator's reason: one reason gives back once. */
  Schema.TaggedStruct("CompensateRun", {
    keyId: KeyId,
    runId: RunId,
    ref: Schema.String,
    amount: Credits,
    reason: Schema.String,
  }),
  Schema.TaggedStruct("RunState", { runId: RunId }),
])
export type CreditsRequest = typeof CreditsRequest.Type

/** An invite as the model holds it: its terms, uses, revocation and the email it is for (its key). */
export const InviteCard = Schema.Struct({
  ...InviteTerms,
  used: Schema.Int,
  revoked: Schema.Boolean,
  emailKey: Schema.NullOr(EmailKey),
})
export type InviteCard = typeof InviteCard.Type

/** Gives the link anything at `at`: not revoked, not used up, not expired. The model decides by the same rule. */
export const inviteUsableAt = (invite: InviteCard, at: number): boolean =>
  !invite.revoked && invite.used < invite.maxUses && (invite.expiresAt === null || invite.expiresAt > at)

const Done = Schema.Struct({ done: Schema.Literal(true) })
const Unavailable = Schema.TaggedStruct("Unavailable", {})
const Limits = { maxRps: Schema.Int, maxDurationS: Schema.Int, maxConcurrentRuns: Schema.Int }

export const RevokeResult = Schema.Union([Schema.TaggedStruct("Revoked", {}), Unavailable])
/** `AlreadyClaimed`: this account took the invite before; its limits are given so a lost answer can still raise them. */
export const ClaimResult = Schema.Union([
  Schema.TaggedStruct("Claimed", { balance: Credits, ...Limits }),
  Schema.TaggedStruct("AlreadyClaimed", Limits),
  Unavailable,
  /** The invite is for another email (#256): nothing taken. */
  Schema.TaggedStruct("OtherEmail", {}),
])
export type ClaimResult = typeof ClaimResult.Type

/** A grant: `applied: false` when its reason was already used. */
export const Applied = Schema.Struct({ applied: Schema.Boolean, balance: Credits })
export type Applied = typeof Applied.Type

/** What a purchase's return took: the unspent part of what its refunds newly cover. */
export const ReturnResult = Schema.Struct({ taken: Credits, balance: Credits })
export type ReturnResult = typeof ReturnResult.Type

/** The account's balance as the model holds it: what `op credits:check` compares with the ledger. */
export const Balance = Schema.Struct({ balance: Credits })

export const LaunchResult = Schema.Union([
  Schema.TaggedStruct("Launched", { balance: Credits }),
  Schema.TaggedStruct("InsufficientCredits", { price: Credits, balance: Credits }),
  /** The key's own limits (6.20): one run, or its UTC day or month with what it has spent. */
  Schema.TaggedStruct("KeyRunBudget", { price: Credits, limit: Credits }),
  Schema.TaggedStruct("KeyPeriodBudget", {
    period: Schema.Literals(["day", "month"]),
    price: Credits,
    limit: Credits,
    spent: Credits,
  }),
  /** The reconciliation gave this request up: it is never launched. */
  Schema.TaggedStruct("Abandoned", {}),
])
export type LaunchResult = typeof LaunchResult.Type

/**
 * `closed: false`: another closer closed the run first, or `refused` says why the model would not: the deadline has
 * not come (`NotOverdue`), or the path does not fit the run (`NotClosable`).
 */
export const CloseResult = Schema.Struct({
  closed: Schema.Boolean,
  charge: Credits,
  refused: Schema.NullOr(Schema.Literals(["NotOverdue", "NotClosable"])),
})
export type CloseResult = typeof CloseResult.Type

export const PartClaimResult = Schema.Union([
  Schema.TaggedStruct("Claimed", {}),
  Schema.TaggedStruct("JobUnavailable", {}),
])
export const AbandonResult = Schema.Union([
  Schema.TaggedStruct("Abandoned", {}),
  Schema.TaggedStruct("AlreadyLaunched", {}),
])
/** `remaining` — parts that took their job and have not ended; `done` — parts ended with a result. */
export const EndPartResult = Schema.Union([
  Schema.TaggedStruct("Ended", { remaining: Schema.Int, done: Schema.Int }),
  Schema.TaggedStruct("ResultNotExpected", {}),
])
export type EndPartResult = typeof EndPartResult.Type
export const StartResult = Schema.Union([Schema.TaggedStruct("Started", {}), Schema.TaggedStruct("NotReady", {})])
export type StartResult = typeof StartResult.Type
/** `NotClosed`: the run is not closed (or not this account's), so its machines are not the operator's to confirm. */
export const GoneResult = Schema.Union([
  Schema.TaggedStruct("Released", { refunded: Credits }),
  Schema.TaggedStruct("NotClosed", {}),
])
export type GoneResult = typeof GoneResult.Type
/** `left` — what the run's charge may still give back. `NotClosed`: the model holds no closed run of this account. */
export const CompensateResult = Schema.Union([
  Schema.TaggedStruct("Compensated", { compensated: Credits, left: Credits }),
  Schema.TaggedStruct("NotClosed", {}),
  Schema.TaggedStruct("CompensationExceeded", { left: Credits }),
])
export type CompensateResult = typeof CompensateResult.Type
/** The run as the model holds it (`op run:check`): `refunded` is what went back once its machines were gone. */
export const RunStateResult = Schema.Struct({
  state: Schema.Literals(["None", "Abandoned", "Starting", "Running", "Closed"]),
  refunded: Credits,
  machinesGone: Schema.Boolean,
  /** What the operator gave back of a closed run's charge. */
  compensated: Credits,
  /** An open run's ended parts' charge, a closed run's whole charge. */
  charge: Credits,
  /** An open run's ended parts and those of them with a result; 0 for any other. */
  ended: Schema.Int,
  done: Schema.Int,
})
export type RunStateResult = typeof RunStateResult.Type

type Input<T extends CreditsRequest["_tag"]> = Omit<Extract<CreditsRequest, { _tag: T }>, "_tag">

/** How code in the edge Worker grants credits and runs a run's life through the model. Throws `CreditsUnavailable` when the model did not answer. */
export interface CreditsPort {
  /**
   * Waits until the ledger has the grant's row. A `ref` already in the ledger adds nothing, including reasons used
   * before the move to the model.
   */
  readonly grant: (input: Input<"Grant">) => Promise<Applied>
  /** Take a refunded purchase's unspent credits; a repeat of the same `total` takes nothing. Returns once the ledger has the row. */
  readonly returnPurchase: (input: Input<"ReturnPurchase">) => Promise<ReturnResult>
  /** The account's balance in the model: it differs from SUM(ledger) only by a fault. */
  readonly balance: (input: Input<"Balance">) => Promise<number>
  /** Issue an invite; it returns once `invites` has its row, so the operator lists it at once. */
  readonly issueInvite: (input: Input<"IssueInvite">) => Promise<void>
  readonly revokeInvite: (input: Input<"RevokeInvite">) => Promise<typeof RevokeResult.Type>
  /** One use, the credits and the account's reason, all or none; an account takes an invite once. */
  readonly claimInvite: (input: Input<"ClaimInvite">) => Promise<ClaimResult>
  /** The invite as the model holds it; `null` for a link never issued. */
  readonly inviteCard: (input: Input<"InviteCard">) => Promise<InviteCard | null>
  /**
   * Take the run's price and create it in the model, both or none (`Launching`); a repeat gets the first answer back.
   * The caller that launched it creates its machines. Returns once `runs.charged_at` is written.
   */
  readonly launch: (input: Input<"Launch">) => Promise<LaunchResult>
  /** The reconciliation gives up a request never launched: a late launch of it is refused. */
  readonly abandonLaunch: (input: Input<"AbandonLaunch">) => Promise<typeof AbandonResult.Type>
  /**
   * Close the run once: the model picks the outcome, the error and the charge. The rest goes back with
   * `confirmMachinesGone`. Returns once the run's row and its parts are written.
   */
  readonly closeRun: (input: Input<"CloseRun">) => Promise<CloseResult>
  /**
   * A part takes its job at its rate, once: `JobUnavailable` once another call has, the run is stopping, late or no
   * longer starting.
   * Returns once `run_parts` (and `runs`, if the load is allowed) are written.
   */
  readonly claimPart: (input: Input<"ClaimPart">) => Promise<typeof PartClaimResult.Type>
  /** A part ended (its result came, or it was lost), once: a repeat gets the first end's answer. Returns once `run_parts` is written. */
  readonly endPart: (input: Input<"EndPart">) => Promise<EndPartResult>
  /** The machines wait for the client's start from `at`. Returns once `runs.armed_until` is written. */
  readonly awaitStart: (input: Input<"AwaitStart">) => Promise<StartResult>
  /** The load starts at `t0`; `NotReady` while a part has not claimed its job, or once a stop was asked. Returns once `runs` is written. */
  readonly startRun: (input: Input<"StartRun">) => Promise<StartResult>
  /** Ask the run to stop: no start after it. Returns once `runs.stop_requested_at` is written. */
  readonly requestStop: (input: Input<"RequestStop">) => Promise<void>
  /** The machines of a closed run are gone (Fly's answer or the operator's word): its refund is paid once. */
  readonly confirmMachinesGone: (input: Input<"ConfirmMachinesGone">) => Promise<GoneResult>
  /** The operator gives back part of a closed run's charge. Returns once `runs.compensated` and the ledger row are written. */
  readonly compensateRun: (input: Input<"CompensateRun">) => Promise<CompensateResult>
  readonly runState: (input: Input<"RunState">) => Promise<RunStateResult>
}

export class CreditsUnavailable extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message)
    this.name = "CreditsUnavailable"
  }
}

/** One call of the model's internal HTTP: the request in, its decoded answer out, `CreditsUnavailable` without one. */
export const modelCall =
  <R extends { readonly _tag: string }>(
    requests: Schema.Codec<R, unknown>,
    send: (body: string) => Promise<Response>,
  ) =>
  async <A>(request: R, result: Schema.Codec<A, unknown>): Promise<A> => {
    // A bad input is the caller's mistake, not the model being away: it throws before anything is sent.
    const body = JSON.stringify(Schema.encodeSync(requests)(request))
    let response: Response
    try {
      response = await send(body)
    } catch (error) {
      throw new CreditsUnavailable(null, String(error))
    }
    const answer: unknown = await response.json().catch(() => undefined)
    if (response.status === 400) throw new Error(`credits refused ${request._tag}: ${JSON.stringify(answer)}`)
    if (!response.ok)
      throw new CreditsUnavailable(response.status, `credits answered ${response.status}: ${JSON.stringify(answer)}`)
    const decoded = Schema.decodeUnknownResult(result)(answer)
    if (Result.isFailure(decoded)) {
      // An answer of another shape is a model of another version: say what did not match, not only the body.
      throw new CreditsUnavailable(
        response.status,
        `credits answered ${response.status} in another shape (${decoded.failure.message}): ${JSON.stringify(answer)}`,
      )
    }
    return decoded.success
  }

/** A port over the model's internal HTTP: `send` posts the JSON body (`env.CREDITS.fetch` in the Worker). */
export function creditsPort(send: (body: string) => Promise<Response>): CreditsPort {
  const call = modelCall(CreditsRequest, send)
  return {
    grant: (input) => call({ _tag: "Grant", ...input }, Applied),
    returnPurchase: (input) => call({ _tag: "ReturnPurchase", ...input }, ReturnResult),
    balance: async (input) => (await call({ _tag: "Balance", ...input }, Balance)).balance,
    issueInvite: async (input) => void (await call({ _tag: "IssueInvite", ...input }, Done)),
    revokeInvite: (input) => call({ _tag: "RevokeInvite", ...input }, RevokeResult),
    claimInvite: (input) => call({ _tag: "ClaimInvite", ...input }, ClaimResult),
    inviteCard: (input) => call({ _tag: "InviteCard", ...input }, Schema.NullOr(InviteCard)),
    launch: (input) => call({ _tag: "Launch", ...input }, LaunchResult),
    abandonLaunch: (input) => call({ _tag: "AbandonLaunch", ...input }, AbandonResult),
    closeRun: (input) => call({ _tag: "CloseRun", ...input }, CloseResult),
    claimPart: (input) => call({ _tag: "ClaimPart", ...input }, PartClaimResult),
    endPart: (input) => call({ _tag: "EndPart", ...input }, EndPartResult),
    awaitStart: (input) => call({ _tag: "AwaitStart", ...input }, StartResult),
    startRun: (input) => call({ _tag: "StartRun", ...input }, StartResult),
    requestStop: async (input) => void (await call({ _tag: "RequestStop", ...input }, Done)),
    confirmMachinesGone: (input) => call({ _tag: "ConfirmMachinesGone", ...input }, GoneResult),
    compensateRun: (input) => call({ _tag: "CompensateRun", ...input }, CompensateResult),
    runState: (input) => call({ _tag: "RunState", ...input }, RunStateResult),
  }
}
