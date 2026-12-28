import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { InviteTerms } from "./InviteTerms.ts"

/** An invite issued before the move to the model came over as D1 had it. Nothing records it now; old streams have it. */
export class InviteCarriedOver extends Domain.Event("InviteCarriedOver", {
  ...InviteTerms.fields,
  used: Schema.Int,
  revoked: Schema.Boolean,
}) {}
