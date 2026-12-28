import * as Domain from "@alchemy.run/domain"

/** The schedule is not being launched by this caller: another took it, or it has ended. */
export class NotClaimant extends Domain.Rejection("NotClaimant") {}
