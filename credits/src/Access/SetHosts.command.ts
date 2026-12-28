import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { By, HostsSet } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"

/** An open account's hosts, whole: the canonical JSON the edge checked and made. */
export class SetHosts extends Domain.Command("SetHosts", {
  input: { accountId: AccountId, hosts: Schema.String, at: Schema.Int, by: By },
  events: [HostsSet],
  rejects: [NotCarried, AccountRevoked],
}) {}
