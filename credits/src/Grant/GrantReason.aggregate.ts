import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { GrantReasonId } from "./GrantReason.id.ts"
import { GrantReasonUsed, PurchaseReturned } from "./GrantReason.events.ts"

/** A reason credits were added for, used at most once. Only decisions record on it, together with the account. */
export class GrantReason extends Domain.Aggregate("GrantReason", {
  id: GrantReasonId,
  state: Schema.Union([
    Schema.TaggedStruct("Free", {}),
    /** `returned`: a purchase's credits its refunds cover; absent when none. */
    Schema.TaggedStruct("Used", { returned: Schema.optionalKey(Credits) }),
  ]),
  initial: { _tag: "Free" },
  events: [GrantReasonUsed, PurchaseReturned],
  evolve: {
    GrantReasonUsed: () => ({ _tag: "Used" as const }),
    PurchaseReturned: (_reason, event) => ({ _tag: "Used" as const, returned: event.total }),
  },
}) {}
