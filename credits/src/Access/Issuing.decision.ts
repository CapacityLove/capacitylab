import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyIssued } from "./AccessKey.events.ts"
import { MAX_LIVE_KEYS } from "./AccessTerms.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { Customer } from "./Customer.aggregate.ts"
import { KeysCounted } from "./Customer.events.ts"
import { IssueAccessKey, TooManyKeys } from "./IssueAccessKey.command.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/**
 * Issue a key on an open account below its limit of live keys. The account's count is the truth: two issues for the
 * last slot meet on it, and expired keys leave it only through `Lapsing`.
 */
export class Issuing extends Domain.Decision(IssueAccessKey, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None") return new NotCarried()
    if (customer.state._tag === "Revoked") return new AccountRevoked()
    if (key.state._tag !== "None") return new StaleKeys()
    if (customer.state.held >= MAX_LIVE_KEYS) return new TooManyKeys()
    return [
      key.record(
        new AccessKeyIssued({
          accountId: command.accountId,
          scopes: command.scopes,
          expiresAt: command.expiresAt,
          main: false,
          label: command.label,
          secretHash: command.secretHash,
          hint: command.hint,
          createdBy: command.by.startsWith("ak_") ? command.by : null,
          createdAt: command.at,
          by: command.by,
        }),
      ),
      customer.record(new KeysCounted({ heldAfter: customer.state.held + 1 })),
    ]
  },
  transitions: {
    // No issue makes an account hold more live keys than the limit.
    WithinLimit: ({ after, events }) =>
      events.length === 0 || (after.customer._tag === "Open" && after.customer.held <= MAX_LIVE_KEYS),
    // An issue adds one live key, and one to the count.
    CountsHeld: ({ before, after, events }) =>
      events.length === 0 ||
      (before.customer._tag === "Open" &&
        after.customer._tag === "Open" &&
        after.customer.held === before.customer.held + 1 &&
        before.key._tag === "None" &&
        after.key._tag === "Live"),
  },
}) {}
