import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { EmailKey, InviteKey } from "./Invite.id.ts"
import type { InviteTerms } from "./InviteTerms.ts"

/** One change to the `invites` row of a link (by its key, the token's hash). */
export type InviteChange =
  | ({ readonly _tag: "Issued"; readonly key: InviteKey; readonly at: number } & InviteTerms)
  | { readonly _tag: "Bound"; readonly key: InviteKey; readonly emailKey: EmailKey }
  | { readonly _tag: "Claimed"; readonly key: InviteKey; readonly usedAfter: number }
  | { readonly _tag: "Revoked"; readonly key: InviteKey; readonly at: number }

/** An invite row as the operator lists it. */
export interface InviteRow extends InviteTerms {
  readonly key: InviteKey
  readonly used: number
  readonly revokedAt: number | null
  readonly createdAt: number
  readonly emailKey: EmailKey | null
}

/**
 * Where the InviteDirectory projection writes: the `invites` table in D1, in memory for tests.
 * Like the ledger's store, its methods need only the runtime a D1 binding reads, and a failed write is a defect.
 *
 * @effect-expect-leaking RuntimeContext
 */
export class InviteDirectoryStore extends Context.Service<
  InviteDirectoryStore,
  {
    /** Apply each change in order. A redelivered change writes the same row again. */
    readonly apply: (changes: ReadonlyArray<InviteChange>) => Effect.Effect<void, never, RuntimeContext>
    readonly find: (key: InviteKey) => Effect.Effect<InviteRow | null, never, RuntimeContext>
  }
>()("capacitylab-edge/credits/src/Invite/InviteDirectoryStore") {}

/** The directory in memory: what the D1 store keeps, for the model's tests. */
export const MemoryInviteDirectoryStore = Layer.sync(InviteDirectoryStore, () => {
  const rows = new Map<InviteKey, InviteRow>()
  const change = (key: InviteKey, update: (row: InviteRow) => InviteRow) => {
    const row = rows.get(key)
    if (row) rows.set(key, update(row))
  }
  return InviteDirectoryStore.of({
    apply: (changes) =>
      Effect.sync(() => {
        for (const c of changes) {
          switch (c._tag) {
            case "Issued": {
              const { _tag, at, ...terms } = c
              if (!rows.has(c.key))
                rows.set(c.key, { ...terms, used: 0, revokedAt: null, createdAt: at, emailKey: null })
              break
            }
            case "Bound":
              change(c.key, (row) => ({ ...row, emailKey: c.emailKey }))
              break
            case "Claimed":
              change(c.key, (row) => ({ ...row, used: Math.max(row.used, c.usedAfter) }))
              break
            case "Revoked":
              change(c.key, (row) => ({ ...row, revokedAt: row.revokedAt ?? c.at }))
              break
          }
        }
      }),
    find: (key) => Effect.sync(() => rows.get(key) ?? null),
  })
})
