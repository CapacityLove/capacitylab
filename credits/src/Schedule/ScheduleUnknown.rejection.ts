import * as Domain from "@alchemy.run/domain"

/** The model holds no such schedule of this account. */
export class ScheduleUnknown extends Domain.Rejection("ScheduleUnknown") {}
