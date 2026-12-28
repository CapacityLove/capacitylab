import * as Schema from "effect/Schema"

/** An access key of an account (`access_keys.id`, `ak_…`). The edge makes it at the request that issues the key. */
export const AccessKeyId = Schema.String.pipe(Schema.brand("AccessKeyId"))
export type AccessKeyId = typeof AccessKeyId.Type
