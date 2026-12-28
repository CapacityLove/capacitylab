import * as Domain from "@alchemy.run/domain"

/** Never issued, revoked, expired or used up: the link no longer gives anything. */
export class InviteUnavailable extends Domain.Rejection("InviteUnavailable") {}
