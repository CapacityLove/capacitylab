import * as Domain from "@alchemy.run/domain"

/** The invite is for another email than the signed-in person's verified one, or the claimant has none (a guest). */
export class InviteForAnotherEmail extends Domain.Rejection("InviteForAnotherEmail") {}
