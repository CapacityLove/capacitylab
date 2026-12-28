import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyRevoked } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { By, KeysCounted } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** Revoke a key. A revoked key records nothing again. */
export class RevokeAccessKey extends Domain.Command("RevokeAccessKey", {
  input: { accountId: AccountId, keyId: AccessKeyId, at: Schema.Int, by: By },
  events: [AccessKeyRevoked, KeysCounted],
  rejects: [NotCarried, StaleKeys],
}) {}
