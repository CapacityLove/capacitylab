import { canonicalHash } from "./canonical-hash.js"
import type { Id } from "../../shared/program/primitives.js"

/**
 * The canonical JSON form (RFC 8785 JCS key order; `JSON.stringify` already writes JCS numbers and
 * strings for the finite numbers and well-formed strings our documents hold) and its SHA-256
 * digest. A leaf module: the policy kernel digests every
 * passport at declaration, so this must not import a module that declares policies.
 */

/**
 * The one string order of every canonical form and every deterministic ordering: UTF-16 code-unit
 * order, the key order RFC 8785 (JSON Canonicalization Scheme) mandates. It reads no locale, so
 * the same value hashes alike on every machine. Showing values to a person in another order is a
 * presentation concern with its own comparator, never this one.
 */
export function stableStringCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
export function sha256<Tag extends string = string>(value: unknown): Id<Tag> {
  return `sha256:${canonicalHash(canonicalJson(value))}` as Id<Tag>
}
/** The compact canonical form: `sortJson`'s value without whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}
/**
 * The canonical value every serializer writes: object members in `stableStringCompare` order at
 * every depth, array order and scalars kept. Compact (`canonicalJson`) and pretty, newline-ended
 * artifacts are different byte forms of it; a digest of their bytes is not `sha256`'s.
 */
export function sortJson<T>(value: T): T
export function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => sortJson(item))
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => stableStringCompare(left, right))
        .map(([key, item]) => [key, sortJson(item)]),
    )
  }
  return value
}
