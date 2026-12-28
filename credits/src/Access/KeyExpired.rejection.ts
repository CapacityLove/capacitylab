import * as Domain from "@alchemy.run/domain"

/** The access key has expired. */
export class KeyExpired extends Domain.Rejection("KeyExpired") {}
