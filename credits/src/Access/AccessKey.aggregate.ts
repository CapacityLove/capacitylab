import * as Domain from "@alchemy.run/domain"
import {
  AccessKeyCarriedOver,
  AccessKeyExtended,
  AccessKeyIssued,
  AccessKeyLapsed,
  AccessKeyRestated,
  AccessKeyRestored,
  AccessKeyRevoked,
  AccessKeyRotated,
} from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { AccessKeyState, keyFieldsOf } from "./AccessKeyState.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { RestateAccessKey } from "./RestateAccessKey.command.ts"

/**
 * One access key: its account, scopes, expiry and secret's hash. Issued, rotated, revoked, extended and restored
 * through decisions that read its account too.
 */
export class AccessKey extends Domain.Aggregate("AccessKey", {
  id: AccessKeyId,
  state: AccessKeyState,
  initial: { _tag: "None" },
  commands: [RestateAccessKey],
  events: [
    AccessKeyIssued,
    AccessKeyRotated,
    AccessKeyRevoked,
    AccessKeyLapsed,
    AccessKeyExtended,
    AccessKeyRestored,
    AccessKeyCarriedOver,
  ],
  keyOf: (command) => command.keyId,
  decide: {
    RestateAccessKey: (key, command) => {
      if (key._tag === "None") return new NotCarried()
      return [new AccessKeyRestated({ accountId: key.accountId, state: key, at: command.at, by: command.by })]
    },
  },
  evolve: {
    AccessKeyIssued: (_, event) => ({ _tag: "Live" as const, ...keyFieldsOf(event) }),
    AccessKeyRotated: (key, event) =>
      key._tag === "Live" ? { ...key, secretHash: event.secretHash, hint: event.hint } : key,
    AccessKeyRevoked: (key, event) =>
      key._tag === "Live" || key._tag === "Lapsed"
        ? { _tag: "Revoked" as const, ...keyFieldsOf(key), at: event.at }
        : key,
    AccessKeyLapsed: (key) => (key._tag === "Live" ? { _tag: "Lapsed" as const, ...keyFieldsOf(key) } : key),
    AccessKeyExtended: (key, event) =>
      key._tag === "Live" || key._tag === "Lapsed"
        ? { _tag: "Live" as const, ...keyFieldsOf(key), expiresAt: event.expiresAt }
        : key,
    AccessKeyRestored: (key, event) =>
      key._tag === "None"
        ? key
        : {
            _tag: "Live" as const,
            ...keyFieldsOf(key),
            expiresAt: null,
            secretHash: event.secretHash,
            hint: event.hint,
          },
    AccessKeyCarriedOver: (_, event) =>
      event.revokedAt !== null
        ? { _tag: "Revoked" as const, ...keyFieldsOf(event), at: event.revokedAt }
        : event.lapsed
          ? { _tag: "Lapsed" as const, ...keyFieldsOf(event) }
          : { _tag: "Live" as const, ...keyFieldsOf(event) },
    AccessKeyRestated: (key) => key,
  },
  transitions: {
    // A key keeps its account and whether it is the main one.
    KeepsAccount: ({ before, after }) =>
      before._tag === "None" ||
      (after._tag !== "None" && after.accountId === before.accountId && after.main === before.main),
    // Only the main key comes back from revoked.
    OnlyMainComesBack: ({ before, after }) => before._tag !== "Revoked" || after._tag === "Revoked" || before.main,
  },
}) {}
