import * as Domain from "@alchemy.run/domain"
import { Credits } from "./Credits.ts"

/** An amount that must be above zero is not. */
export class NotPositive extends Domain.Rejection("NotPositive", { amount: Credits }) {}
