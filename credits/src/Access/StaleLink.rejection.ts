import * as Domain from "@alchemy.run/domain"

/** The Clerk user the command names is not the one the account is linked to: read it again. */
export class StaleLink extends Domain.Rejection("StaleLink") {}
