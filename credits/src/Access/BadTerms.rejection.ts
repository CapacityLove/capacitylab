import * as Domain from "@alchemy.run/domain"

/** A limit below 1. */
export class BadTerms extends Domain.Rejection("BadTerms") {}
