import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyExtended } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { By, KeysCounted } from "./Customer.events.ts"
import { KeyRevoked } from "./KeyRevoked.rejection.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** The operator's new expiry of a key (`null`: none). A lapsed key is held again, past the limit of live keys. */
export class ExtendAccessKey extends Domain.Command("ExtendAccessKey", {
  input: { accountId: AccountId, keyId: AccessKeyId, expiresAt: Schema.NullOr(Schema.Int), at: Schema.Int, by: By },
  events: [AccessKeyExtended, KeysCounted],
  rejects: [NotCarried, StaleKeys, AccountRevoked, KeyRevoked],
}) {}
