// Права ключа доступа (openspec/specs/edge-api, архив scoped-keys): один список для API, CLI и кабинета.
import { Schema } from "effect"

export const SCOPES = ["runs:read", "runs:write", "settings:write", "keys:manage"] as const

export const Scope = Schema.Literals(SCOPES)
export type Scope = typeof Scope.Type

/** Права ключа: непустой список. Повторы схема не отвергает: выпуск ключа их убирает (src/access.ts). */
export const Scopes = Schema.NonEmptyArray(Scope)

/** Право, которое нужно эндпоинту: конкретное или «любой годный ключ». */
export type RequiredScope = Scope | "any"

/** Права с подразумеваемыми: `runs:write` включает `runs:read`. */
export function expandScopes(scopes: ReadonlyArray<Scope>): ReadonlySet<Scope> {
  const all = new Set<Scope>(scopes)
  if (all.has("runs:write")) all.add("runs:read")
  return all
}

export const hasScope = (scopes: ReadonlyArray<Scope>, required: RequiredScope): boolean =>
  required === "any" || expandScopes(scopes).has(required)
