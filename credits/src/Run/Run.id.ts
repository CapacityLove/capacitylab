import * as Schema from "effect/Schema"

/** A run: `runs.id` in D1. */
export const RunId = Schema.String.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type
