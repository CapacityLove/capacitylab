import * as Domain from "@alchemy.run/domain"
import { Credits } from "../Credits.ts"

/** The reason was spent. */
export class GrantReasonUsed extends Domain.Event("GrantReasonUsed", {}) {}

/** Refunds of the purchase cover `total` of its credits. */
export class PurchaseReturned extends Domain.Event("PurchaseReturned", { total: Credits }) {}

/** `reasonId` is not `<accountId>/<ref>`. */
export class WrongReason extends Domain.Rejection("WrongReason") {}
