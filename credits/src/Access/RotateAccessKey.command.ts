import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyRotated } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { By, MainHintSet } from "./Customer.events.ts"
import { KeyExpired } from "./KeyExpired.rejection.ts"
import { KeyRevoked } from "./KeyRevoked.rejection.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** A new secret for a live key of an open account. */
export class RotateAccessKey extends Domain.Command("RotateAccessKey", {
  input: {
    accountId: AccountId,
    keyId: AccessKeyId,
    secretHash: Schema.String,
    hint: Schema.NullOr(Schema.String),
    at: Schema.Int,
    by: By,
  },
  events: [AccessKeyRotated, MainHintSet],
  rejects: [NotCarried, AccountRevoked, StaleKeys, KeyRevoked, KeyExpired],
}) {}
