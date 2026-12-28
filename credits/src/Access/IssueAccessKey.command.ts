import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyIssued } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { By, KeysCounted } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** The account holds as many live keys as it may. */
export class TooManyKeys extends Domain.Rejection("TooManyKeys") {}

/** Issue an access key. `keyId` is new: the edge makes it at the request. */
export class IssueAccessKey extends Domain.Command("IssueAccessKey", {
  input: {
    accountId: AccountId,
    keyId: AccessKeyId,
    scopes: Schema.String,
    expiresAt: Schema.NullOr(Schema.Int),
    label: Schema.String,
    secretHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    at: Schema.Int,
    by: By,
  },
  events: [AccessKeyIssued, KeysCounted],
  rejects: [NotCarried, AccountRevoked, TooManyKeys, StaleKeys],
}) {}
