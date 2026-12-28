import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { ClerkUserCarriedOver, ClerkUserLinked, ClerkUserUnlinked } from "./ClerkUser.events.ts"
import { ClerkUserKey } from "./ClerkUser.id.ts"

export const ClerkUserState = Schema.Union([
  Schema.TaggedStruct("None", {}),
  Schema.TaggedStruct("Linked", { accountId: AccountId }),
])
export type ClerkUserState = typeof ClerkUserState.Type

/** A Clerk user and the one account it sees in the cabinet. Linked and unlinked by decisions that change the account too. */
export class ClerkUser extends Domain.Aggregate("ClerkUser", {
  id: ClerkUserKey,
  state: ClerkUserState,
  initial: { _tag: "None" },
  events: [ClerkUserLinked, ClerkUserUnlinked, ClerkUserCarriedOver],
  evolve: {
    ClerkUserLinked: (_, event) => ({ _tag: "Linked" as const, accountId: event.accountId }),
    ClerkUserUnlinked: () => ({ _tag: "None" as const }),
    ClerkUserCarriedOver: (_, event) => ({ _tag: "Linked" as const, accountId: event.accountId }),
  },
  transitions: {
    // A user moves to another account only through no account.
    NeverMovesDirectly: ({ before, after }) =>
      before._tag !== "Linked" || after._tag !== "Linked" || after.accountId === before.accountId,
  },
}) {}
