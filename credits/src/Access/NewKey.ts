import * as Schema from "effect/Schema"
import { AccessKeyId } from "./AccessKey.id.ts"

/** A key the edge made for a new account: its id, its secret's SHA-256 and hint, its scopes (JSON) and label. */
export const NewKey = Schema.Struct({
  id: AccessKeyId,
  secretHash: Schema.String,
  hint: Schema.NullOr(Schema.String),
  scopes: Schema.String,
  label: Schema.String,
})
export type NewKey = typeof NewKey.Type
