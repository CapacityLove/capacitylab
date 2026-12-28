import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKeyLapsed } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { By, KeysCounted } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** A key expired by `at` leaves its account's count: the edge sends it when an issue meets the limit. */
export class LapseAccessKey extends Domain.Command("LapseAccessKey", {
  input: { accountId: AccountId, keyId: AccessKeyId, at: Schema.Int, by: By },
  events: [AccessKeyLapsed, KeysCounted],
  rejects: [NotCarried, StaleKeys],
}) {}
