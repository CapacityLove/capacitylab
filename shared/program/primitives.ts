import { Schema } from "effect"
import type { Brand } from "effect"
/**
 * A nominal identifier: a `string` at runtime with a phantom tag at compile
 * time, so a transposed argument is a type error and nothing about a serialised
 * payload changes.
 */
export type Id<Tag extends string> = string & Brand.Brand<Tag>
const PLAIN_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u
const CHECKSUM = /^sha256:[0-9a-f]{64}$/u
/** The longest caller-supplied identifier (`plainId`). */
export const plainIdMaxLength = 120
export const plainIdString = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(plainIdMaxLength),
  Schema.isPattern(PLAIN_ID),
)
/** A content digest. */
export const checksumString = Schema.String.check(Schema.isPattern(CHECKSUM))
/** A native RFC UUID. */
export const opaqueIdString = Schema.String.check(Schema.isUUID())
/**
 * The tagged forms. Each identifier concept takes its own tag, so two concepts that are both
 * `plainId`-shaped are not interchangeable. `Schema.brand` accepts one concrete tag, never a union.
 */
type BrandTag<Tag extends string> = Parameters<typeof Schema.brand<Tag>>[0]
export const plainId = <Tag extends string>(tag: BrandTag<Tag>) => {
  return plainIdString.pipe(Schema.brand<Tag>(tag))
}
export const digest = <Tag extends string>(tag: BrandTag<Tag>) => {
  return checksumString.pipe(Schema.brand<Tag>(tag))
}
export const opaqueId = <Tag extends string>(brand: BrandTag<Tag>) => opaqueIdString.pipe(Schema.brand<Tag>(brand))
