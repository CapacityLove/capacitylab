// The access part of the model's internal HTTP: each request of shared/access.ts as a command, answered once the
// Customers projection has written it. Refusals are answers, not failures: the edge maps each to its response.
import * as Effect from "effect/Effect"
import { AccessRefusal, type AccessRequest, type AccessResult } from "../../shared/access.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { ClerkUserKey } from "../src/Access/ClerkUser.id.ts"
import { type ClerkLink, Personal } from "../src/Access/Personal.ts"
import { CreditsApi } from "../src/Credits.api.ts"

const done: AccessResult = { _tag: "Done" }
const refused = (reason: AccessRefusal, accountId: string | null = null): AccessResult => ({
  _tag: "Refused",
  reason,
  accountId: accountId as never,
})

const refusalTags = new Set<string>(AccessRefusal.literals)

/** Each rejection a command returns, as its refusal: what is not one (a timeout, a reused id) stays a failure. */
const asRefusals = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    effect,
    (error): error is Extract<E, { readonly _tag: AccessRefusal }> => refusalTags.has(error._tag),
    (error) => Effect.succeed(refused(error._tag)),
  )

/** The model's key of a Clerk user: the SHA-256 of its `user_…` id, in hex. */
export const clerkKeyOf = (clerkUserId: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(clerkUserId))).pipe(
    Effect.map((digest) =>
      ClerkUserKey.make([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")),
    ),
  )

export const answerAccess = Effect.fnUntraced(function* (request: AccessRequest) {
  const credits = yield* CreditsApi.clientInProcess
  const accountId = AccountId.make("keyId" in request ? request.keyId : "")
  const seal = (text: string) => Personal.plain(accountId, text)
  const link = (clerkUserId: string) =>
    Effect.map(clerkKeyOf(clerkUserId), (key): ClerkLink => ({ key, id: seal(clerkUserId) }))
  // The rows show the command before the answer: every commit, on every stream, is waited on.
  const projected = <
    A extends { readonly commits: ReadonlyArray<{ readonly stream: string; readonly version: number }> },
  >(
    sent: A,
  ) => Effect.as(credits.CustomerProjected({ accountId }, { atLeast: sent.commits }), done)
  // The account that has the user: its row is written before the edge reads it.
  const linkedTo = (other: AccountId) =>
    Effect.as(
      credits.CustomerProjected({ accountId: other }, { atLeast: [{ stream: `Customer/${other}`, version: 1 }] }),
      refused("UserLinked", other),
    )
  const options = (verb: string, id: string, requestId: string) => ({ commandId: `${verb}:${id}:${requestId}` })
  switch (request._tag) {
    case "OpenAccount": {
      const key = (made: NonNullable<typeof request.guest>) => ({
        id: made.id,
        secretHash: made.keyHash,
        hint: made.hint,
        scopes: made.scopes,
        label: made.label,
      })
      return yield* credits
        .OpenAccount(
          {
            accountId,
            main: key(request.main),
            guest: request.guest === null ? null : key(request.guest),
            terms: request.terms,
            hosts: request.hosts,
            label: seal(request.label),
            email: request.email === null ? null : seal(request.email),
            clerk: request.clerkUserId === null ? null : yield* link(request.clerkUserId),
            at: request.at,
            by: request.by,
          },
          { commandId: `open:${accountId}` },
        )
        .pipe(
          Effect.flatMap(projected),
          Effect.catchTag("UserLinked", ({ accountId: other }) => linkedTo(other)),
          asRefusals,
        )
    }
    case "BindGuest":
      return yield* credits
        .BindGuest(
          {
            accountId,
            guest: AccessKeyId.make(request.guestKeyId),
            clerk: yield* link(request.clerkUserId),
            label: seal(request.label),
            email: request.email === null ? null : seal(request.email),
            at: request.at,
            by: request.by,
          },
          options("bind", accountId, request.requestId),
        )
        .pipe(
          Effect.flatMap(projected),
          Effect.catchTag("UserLinked", ({ accountId: other }) => linkedTo(other)),
          asRefusals,
        )
    case "IssueAccessKey":
      return yield* credits
        .IssueAccessKey(
          {
            accountId,
            keyId: AccessKeyId.make(request.accessKeyId),
            scopes: request.scopes,
            expiresAt: request.expiresAt,
            label: request.label,
            secretHash: request.keyHash,
            hint: request.hint,
            at: request.at,
            by: request.by,
          },
          options("issue", request.accessKeyId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "LapseAccessKey":
      return yield* credits
        .LapseAccessKey(
          { accountId, keyId: AccessKeyId.make(request.accessKeyId), at: request.at, by: request.by },
          options("lapse", request.accessKeyId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "RotateAccessKey":
      return yield* credits
        .RotateAccessKey(
          {
            accountId,
            keyId: AccessKeyId.make(request.accessKeyId),
            secretHash: request.keyHash,
            hint: request.hint,
            at: request.at,
            by: request.by,
          },
          options("rotate", request.accessKeyId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "RevokeAccessKey":
      return yield* credits
        .RevokeAccessKey(
          { accountId, keyId: AccessKeyId.make(request.accessKeyId), at: request.at, by: request.by },
          options("revoke", request.accessKeyId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "ExtendAccessKey":
      return yield* credits
        .ExtendAccessKey(
          {
            accountId,
            keyId: AccessKeyId.make(request.accessKeyId),
            expiresAt: request.expiresAt,
            at: request.at,
            by: request.by,
          },
          options("extend", request.accessKeyId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "RestoreMain":
      return yield* credits
        .RestoreMain(
          {
            accountId,
            keyId: AccessKeyId.make(request.accessKeyId),
            secretHash: request.keyHash,
            hint: request.hint,
            at: request.at,
            by: request.by,
          },
          options("restore", accountId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "SetTerms":
      return yield* credits
        .SetTerms(
          { accountId, terms: request.terms, at: request.at, by: request.by },
          options("terms", accountId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "SetHosts":
      return yield* credits
        .SetHosts(
          { accountId, hosts: request.hosts, at: request.at, by: request.by },
          options("hosts", accountId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "Relink":
      return yield* credits
        .Relink(
          {
            accountId,
            from: request.from === null ? null : yield* clerkKeyOf(request.from),
            to: request.to === null ? null : yield* link(request.to),
            at: request.at,
            by: request.by,
          },
          options("relink", accountId, request.requestId),
        )
        .pipe(
          Effect.flatMap(projected),
          Effect.catchTag("UserLinked", ({ accountId: other }) => Effect.succeed(refused("UserLinked", other))),
          asRefusals,
        )
    case "RevokeAccount":
      return yield* credits
        .RevokeAccount(
          { accountId, at: request.at, by: request.by },
          options("revoke-account", accountId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "CloseAccount":
      return yield* credits
        .CloseAccount(
          {
            accountId,
            clerk: request.clerkUserId === null ? null : yield* clerkKeyOf(request.clerkUserId),
            at: request.at,
            by: request.by,
          },
          options("close", accountId, request.requestId),
        )
        .pipe(Effect.flatMap(projected), asRefusals)
    case "SetKeyLimits":
      return yield* credits
        .SetKeyBudget(
          {
            accountId,
            keyId: AccessKeyId.make(request.accessKeyId),
            ...request.limits,
            at: request.at,
            by: request.by,
          },
          options("limits", request.accessKeyId, request.requestId),
        )
        .pipe(
          Effect.flatMap((sent) => credits.KeyLimitsProjected({ accountId }, { atLeast: sent.commits })),
          Effect.as(done),
        )
    case "RestateAccount": {
      const restated = yield* credits.RestateCustomer({ accountId, at: request.at, by: request.by }).pipe(
        Effect.map((sent) => [...sent.commits]),
        Effect.catchTag("NotCarried", () => Effect.succeed(null)),
      )
      if (restated === null) return refused("NotCarried")
      for (const id of request.accessKeyIds) {
        const sent = yield* credits
          .RestateAccessKey({ keyId: AccessKeyId.make(id), at: request.at, by: request.by })
          .pipe(Effect.catchTag("NotCarried", () => Effect.succeed(null)))
        if (sent !== null) restated.push(...sent.commits)
      }
      return yield* projected({ commits: restated })
    }
    case "AccountCheck":
      return {
        differences: yield* credits.AccountCheck({
          accountId,
          row: { ...request.row, unrevoked: request.unrevoked, unexpired: request.unexpired },
        }),
      }
    case "KeyCheck":
      return {
        differences: yield* credits.KeyCheck({
          keyId: AccessKeyId.make(request.accessKeyId),
          row: { ...request.row, at: request.at },
        }),
      }
  }
})
