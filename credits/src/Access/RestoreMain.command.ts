import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyRestored } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { By, MainRestored } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** The operator's new secret for the main key: live again without expiry, revoked or not. */
export class RestoreMain extends Domain.Command("RestoreMain", {
  input: {
    accountId: AccountId,
    keyId: AccessKeyId,
    secretHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    at: Schema.Int,
    by: By,
  },
  events: [AccessKeyRestored, MainRestored],
  rejects: [NotCarried, AccountRevoked, StaleKeys],
}) {}
