import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyRotated } from "./AccessKey.events.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { Customer } from "./Customer.aggregate.ts"
import { MainHintSet } from "./Customer.events.ts"
import { KeyExpired } from "./KeyExpired.rejection.ts"
import { KeyRevoked } from "./KeyRevoked.rejection.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { RotateAccessKey } from "./RotateAccessKey.command.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** A new secret for a live, unexpired key of an open account: a revoked or closed account's keys stay dead. */
export class Rotating extends Domain.Decision(RotateAccessKey, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None" || key.state._tag === "None") return new NotCarried()
    if (key.state.accountId !== command.accountId) return new StaleKeys()
    if (customer.state._tag === "Revoked") return new AccountRevoked()
    if (key.state._tag === "Revoked") return new KeyRevoked()
    if (key.state._tag === "Lapsed" || (key.state.expiresAt !== null && key.state.expiresAt <= command.at))
      return new KeyExpired()
    const rotated = key.record(
      new AccessKeyRotated({
        accountId: command.accountId,
        secretHash: command.secretHash,
        hint: command.hint,
        at: command.at,
        by: command.by,
      }),
    )
    return key.state.main ? [rotated, customer.record(new MainHintSet({ hint: command.hint }))] : [rotated]
  },
  transitions: {
    // Only an open account's key gets a new secret.
    OpenAccountOnly: ({ before, events }) => events.length === 0 || before.customer._tag === "Open",
  },
}) {}
