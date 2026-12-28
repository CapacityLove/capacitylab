import * as Domain from "@alchemy.run/domain"

/** The keys the command names are not the account's keys as the model holds them: read them again. */
export class StaleKeys extends Domain.Rejection("StaleKeys") {}
