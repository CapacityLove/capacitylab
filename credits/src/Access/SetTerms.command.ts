import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessTerms } from "./AccessTerms.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { BadTerms } from "./BadTerms.rejection.ts"
import { By, TermsSet } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"

/** The operator's terms for an open account; the service's ceilings are checked before. */
export class SetTerms extends Domain.Command("SetTerms", {
  input: { accountId: AccountId, terms: AccessTerms, at: Schema.Int, by: By },
  events: [TermsSet],
  rejects: [NotCarried, AccountRevoked, BadTerms],
}) {}
