import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AccessRequest } from "../../shared/access.ts"
import { CreditsRequest } from "../../shared/credits.ts"
import { ScheduleRequest } from "../../shared/schedules.ts"
import { answerAccess } from "./access.ts"
import { answerSchedule } from "./schedules.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { CreditsApi } from "../src/Credits.api.ts"
import { grantReasonId } from "../src/Grant/GrantReason.id.ts"
import { inviteRef } from "../src/Invite/Invite.id.ts"
import { compensationRef, returnRef } from "../src/Ledger/Ledger.projection.ts"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { periodsOf } from "../src/Budget/periods.ts"
import { launchCommandId } from "../src/Run/LaunchRun.command.ts"
import { RunId } from "../src/Run/Run.id.ts"

/**
 * Answer one port request with the model. A grant and a release return once the ledger has their row, so
 * readers that sum the ledger see them; a command of a run, once the run's row is written.
 */
export const answer = Effect.fnUntraced(function* (request: CreditsRequest) {
  const credits = yield* CreditsApi.clientInProcess
  const accountId = AccountId.make("keyId" in request ? request.keyId : "")
  switch (request._tag) {
    case "Grant": {
      const { ref, amount, kind, note } = request
      // A reason in the ledger already: used before the move to the model, which does not know it, or granted
      // by the model before. Either way nothing is added.
      if (yield* credits.LedgerEntry({ keyId: request.keyId, ref })) {
        return { applied: false, balance: yield* credits.AccountBalance({ keyId: request.keyId }) }
      }
      const sent = yield* credits.GrantCredits({
        accountId,
        ref,
        reasonId: grantReasonId(accountId, ref),
        amount,
        kind,
        note,
      })
      yield* credits.LedgerEntry({ keyId: request.keyId, ref }, { atLeast: sent.commits })
      return sent.reply
    }
    case "ReturnPurchase": {
      const { ref, total } = request
      const sent = yield* credits.ReturnPurchase({ accountId, ref, reasonId: grantReasonId(accountId, ref), total })
      if (sent.reply.taken > 0)
        yield* credits.LedgerEntry({ keyId: request.keyId, ref: returnRef(ref, total) }, { atLeast: sent.commits })
      return sent.reply
    }
    case "Balance":
      return { balance: yield* credits.AccountBalance({ keyId: request.keyId }) }
    case "IssueInvite": {
      const { _tag, key, ...terms } = request
      const sent = yield* credits.IssueInvite({ key: key, ...terms })
      // The operator lists invites from D1: the row is there before the answer.
      yield* credits.InviteListing({ key }, { atLeast: sent.commits })
      return done
    }
    case "RevokeInvite": {
      const sent = yield* credits
        .RevokeInvite({ key: request.key, at: request.at })
        .pipe(Effect.catchTag("InviteUnavailable", () => Effect.succeed(null)))
      if (sent === null) return gone
      yield* credits.InviteListing({ key: request.key }, { atLeast: sent.commits })
      return { _tag: "Revoked" as const }
    }
    case "ClaimInvite": {
      const invite = yield* credits.InviteCard({ key: request.key })
      if (invite === null) return gone
      const ref = inviteRef(invite.inviteId)
      // Credits of this invite in the ledger already: taken before the move to the model, which does not know it. The
      // claim is a repeat then: it only raises the limits.
      const granted = (yield* credits.LedgerEntry({ keyId: request.keyId, ref })) !== null
      const sent = yield* credits
        .ClaimInvite({
          key: request.key,
          accountId,
          ref,
          reasonId: grantReasonId(accountId, ref),
          at: request.at,
          granted,
          emailKey: request.emailKey,
        })
        .pipe(
          Effect.catchTag("InviteUnavailable", () => Effect.succeed(null)),
          Effect.catchTag("InviteForAnotherEmail", () => Effect.succeed("OtherEmail" as const)),
        )
      if (sent === null) return gone
      if (sent === "OtherEmail") return { _tag: "OtherEmail" as const }
      // The account's row shows the raised limits before the answer, as the edge's UPDATE did.
      yield* credits.CustomerProjected({ accountId }, { atLeast: sent.commits })
      const { applied, balance, ...claimed } = sent.reply
      if (!applied) return { _tag: "AlreadyClaimed" as const, ...claimed }
      // Readers sum the ledger: the grant's row is there before the answer, as for any grant.
      if (invite.credits > 0) yield* credits.LedgerEntry({ keyId: request.keyId, ref }, { atLeast: sent.commits })
      yield* credits.InviteListing({ key: request.key }, { atLeast: sent.commits })
      return { _tag: "Claimed" as const, balance, ...claimed }
    }
    case "Launch": {
      const runId = RunId.make(request.runId)
      const { _tag, keyId, accessKeyId, ...plan } = request
      return yield* credits
        .LaunchRun(
          { ...plan, accountId, runId, budgetId: budgetIdOf(accountId, accessKeyId), ...periodsOf(plan.at) },
          { commandId: launchCommandId(runId) },
        )
        .pipe(
          Effect.tap((sent) => credits.RunProjected({ runId }, { atLeast: sent.commits })),
          Effect.map(({ reply }) => ({ _tag: "Launched" as const, balance: reply.balance })),
          Effect.catchTag("InsufficientCredits", ({ price, balance }) =>
            Effect.succeed({ _tag: "InsufficientCredits" as const, price, balance }),
          ),
          Effect.catchTag("KeyRunBudget", ({ price, limit }) =>
            Effect.succeed({ _tag: "KeyRunBudget" as const, price, limit }),
          ),
          Effect.catchTag("KeyPeriodBudget", ({ period, price, limit, spent }) =>
            Effect.succeed({ _tag: "KeyPeriodBudget" as const, period, price, limit, spent }),
          ),
          Effect.catchTag("LaunchAbandoned", () => Effect.succeed({ _tag: "Abandoned" as const })),
        )
    }
    case "AbandonLaunch": {
      const runId = RunId.make(request.runId)
      return yield* credits.AbandonLaunch({ runId, at: request.at }, { commandId: `abandon:${runId}` }).pipe(
        Effect.as({ _tag: "Abandoned" as const }),
        Effect.catchTag("AlreadyLaunched", () => Effect.succeed({ _tag: "AlreadyLaunched" as const })),
      )
    }
    case "CloseRun": {
      const runId = RunId.make(request.runId)
      const { path, at, detail } = request
      const sent = yield* credits
        .CloseRun({ accountId, runId, path, at, detail }, { commandId: `close:${runId}:${path}:${at}` })
        .pipe(
          Effect.catchTags({
            NotOverdue: () => Effect.succeed("NotOverdue" as const),
            NotClosable: () => Effect.succeed("NotClosable" as const),
          }),
        )
      if (typeof sent === "string") return { closed: false, charge: 0, refused: sent }
      // The run's row and its parts are written before the answer.
      yield* credits.RunProjected({ runId }, { atLeast: sent.commits })
      return { ...sent.reply, refused: null }
    }
    case "ClaimPart": {
      const runId = RunId.make(request.runId)
      const { part, rate, at, by } = request
      // One claim a part: the same call repeated gets its claim again, another call (`by`) is refused the job.
      return yield* credits.ClaimPart({ runId, part, rate, at, by }, { commandId: `claim:${runId}:${part}` }).pipe(
        Effect.tap((sent) => credits.RunProjected({ runId }, { atLeast: sent.commits })),
        Effect.as({ _tag: "Claimed" as const }),
        Effect.catchTags({
          JobUnavailable: () => Effect.succeed({ _tag: "JobUnavailable" as const }),
          CommandIdReused: () => Effect.succeed({ _tag: "JobUnavailable" as const }),
        }),
      )
    }
    case "EndPart": {
      const runId = RunId.make(request.runId)
      const { part, rate, outcome, at } = request
      return yield* credits.EndPart({ runId, part, rate, outcome, at }, { commandId: `end:${runId}:${part}` }).pipe(
        Effect.tap((sent) => credits.RunProjected({ runId }, { atLeast: sent.commits })),
        Effect.map(({ reply }) => ({ _tag: "Ended" as const, remaining: reply.remaining, done: reply.done })),
        // A part ends once: the same end repeated gets its answer again, another end of the part is refused.
        Effect.catchTags({
          ResultNotExpected: () => Effect.succeed({ _tag: "ResultNotExpected" as const }),
          CommandIdReused: () => Effect.succeed({ _tag: "ResultNotExpected" as const }),
        }),
      )
    }
    case "AwaitStart": {
      const runId = RunId.make(request.runId)
      return yield* credits.AwaitStart({ runId, at: request.at }, { commandId: `await:${runId}` }).pipe(
        Effect.tap((sent) => credits.RunProjected({ runId }, { atLeast: sent.commits })),
        Effect.as({ _tag: "Started" as const }),
        Effect.catchTags({
          NotReady: () => Effect.succeed({ _tag: "NotReady" as const }),
          CommandIdReused: () => Effect.succeed({ _tag: "Started" as const }),
        }),
      )
    }
    case "StartRun": {
      const runId = RunId.make(request.runId)
      return yield* credits.StartRun({ runId, t0: request.t0 }, { commandId: `start:${runId}:${request.t0}` }).pipe(
        Effect.tap((sent) => credits.RunProjected({ runId }, { atLeast: sent.commits })),
        Effect.as({ _tag: "Started" as const }),
        Effect.catchTag("NotReady", () => Effect.succeed({ _tag: "NotReady" as const })),
      )
    }
    case "RequestStop": {
      const runId = RunId.make(request.runId)
      // `runs.stop_requested_at` is written before the answer: the run's next progress answer carries the stop.
      const sent = yield* credits.RequestStop(
        { runId, at: request.at, ...(request.graceMs === undefined ? {} : { graceMs: request.graceMs }) },
        { commandId: `stop:${runId}:${request.at}` },
      )
      yield* credits.RunProjected({ runId }, { atLeast: sent.commits })
      return { done: true as const }
    }
    case "ConfirmMachinesGone": {
      const runId = RunId.make(request.runId)
      const sent = yield* credits
        .ConfirmMachinesGone(
          {
            accountId,
            runId,
            by: request.by,
            budgetId: budgetIdOf(accountId, request.accessKeyId),
            // Not said by an edge older than the limits: the refund then frees no day.
            ...periodsOf(request.launchedAt ?? 0),
          },
          { commandId: `gone:${runId}:${request.by}` },
        )
        .pipe(Effect.catchTag("NotClosed", () => Effect.succeed(null)))
      if (sent === null) return { _tag: "NotClosed" as const }
      // The run's row and the refund's ledger row are there before the answer.
      // A decision's receipt waits on its first stream only: every commit (the run's and the account's) is waited on.
      yield* credits.RunProjected({ runId }, { atLeast: sent.commits })
      if (sent.reply.refunded > 0)
        yield* credits.LedgerEntry({ keyId: request.keyId, ref: `refund:${runId}` }, { atLeast: sent.commits })
      return { _tag: "Released" as const, refunded: sent.reply.refunded }
    }
    case "CompensateRun": {
      const runId = RunId.make(request.runId)
      const { ref, amount, reason } = request
      const sent = yield* credits
        .CompensateRun(
          { accountId, runId, ref, amount, reason, by: "operator" },
          { commandId: `compensate:${runId}:${ref}` },
        )
        .pipe(
          // A decision answers a repeated `commandId` with its first receipt, whatever the amount or reason this time.
          Effect.catchTags({
            NotClosed: () => Effect.succeed({ _tag: "NotClosed" as const }),
            CompensationExceeded: ({ left }) => Effect.succeed({ _tag: "CompensationExceeded" as const, left }),
          }),
        )
      if ("_tag" in sent) return sent
      // Every commit of the decision is waited on: the run's row and the ledger's row are there before the answer.
      yield* credits.RunProjected({ runId }, { atLeast: sent.commits })
      yield* credits.LedgerEntry({ keyId: request.keyId, ref: compensationRef(runId, ref) }, { atLeast: sent.commits })
      return { _tag: "Compensated" as const, ...sent.reply }
    }
    case "RunState":
      return yield* credits.RunState({ runId: RunId.make(request.runId) })
    case "InviteCard": {
      const invite = yield* credits.InviteCard({ key: request.key })
      if (invite === null) return null
      const { _tag, ...card } = invite
      return card
    }
  }
})

/** Whose budget a run spends: its access key's, or the account's own id, which has no limits. */
const budgetIdOf = (accountId: AccountId, accessKeyId: string | null | undefined) =>
  AccessKeyId.make(accessKeyId ?? accountId)

const done = { done: true as const }
/** The invite gives nothing: never issued, revoked, expired or used up. */
const gone = { _tag: "Unavailable" as const }

interface Answered {
  readonly status: number
  readonly body: unknown
}

/** The model's refusal of a caller's mistake: 400, so the port throws instead of reporting the model unavailable. */
const refused = (error: { readonly _tag: string }) =>
  Effect.succeed<Answered>({ status: 400, body: { error: error._tag } })

/** The model did not answer: 503, and the port reports it unavailable. */
const unavailable = (error: { readonly _tag: string }) =>
  Effect.succeed<Answered>({ status: 503, body: { error: String(error) } })

/** How each failure of `answer` is told to the port: a refusal (400) or the model being away (503). */
export const failureAnswers = {
  NotPositive: refused,
  // A revoked account's caller is refused at the edge before it gets here.
  AccountRevoked: refused,
  WrongReason: refused,
  // The edge grants a purchase before it returns it.
  NotGranted: refused,
  InviteExists: refused,
  BadPlan: refused,
  BadSchedule: refused,
  BadBudget: refused,
  // The edge has the account's row and the model has no account: a fault to repair, not a refusal.
  NotCarried: unavailable,
  CommandIdReused: unavailable,
  ConsistencyTimeout: unavailable,
  RpcClientError: unavailable,
}

/** Every failure is sorted by `failureAnswers`: a command's new rejection does not compile until it is listed there. */
const settle = <R>(answered: Effect.Effect<Answered, never, R>) => answered

type Request = CreditsRequest | AccessRequest | ScheduleRequest
const accessTags = new Set<string>(AccessRequest.members.map((member) => member.fields._tag.schema.literal))
const isAccess = (request: Request): request is AccessRequest => accessTags.has(request._tag)
const scheduleTags = new Set<string>(ScheduleRequest.members.map((member) => member.fields._tag.schema.literal))
const isSchedule = (request: Request): request is ScheduleRequest => scheduleTags.has(request._tag)

/** The internal HTTP answer to a request body: 200 with the result, 400 for a refusal, 503 when the model failed. */
export const respond = (body: unknown) =>
  Schema.decodeUnknownEffect(Schema.Union([CreditsRequest, AccessRequest, ScheduleRequest]))(body).pipe(
    Effect.matchEffect({
      onFailure: (error) => Effect.succeed<Answered>({ status: 400, body: { error: `bad_request: ${error.message}` } }),
      onSuccess: (request) =>
        settle(
          Effect.gen(function* () {
            if (isAccess(request)) return yield* answerAccess(request)
            if (isSchedule(request)) return yield* answerSchedule(request)
            return yield* answer(request)
          }).pipe(
            Effect.scoped,
            Effect.map((result): Answered => ({ status: 200, body: result })),
            Effect.catchTags(failureAnswers),
          ),
        ),
    }),
    Effect.catchCause((cause) =>
      Effect.logError("credits_failed", cause).pipe(Effect.as({ status: 500, body: { error: "credits_failed" } })),
    ),
  )
