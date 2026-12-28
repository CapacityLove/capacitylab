import * as Domain from "@alchemy.run/domain"

/** The account is revoked or closed: nothing about it changes but its keys' revocation. */
export class AccountRevoked extends Domain.Rejection("AccountRevoked") {}
