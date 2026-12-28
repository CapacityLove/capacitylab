// `literal_secret`: учётные данные, записанные прямо в теле или строке запроса LOAD/. Пока предупреждение: старые
// папки с тестовым паролем в теле ещё должны проходить; ошибкой станет в следующем выпуске.
import { Predicate } from "effect"
import { secretKind } from "./import/secrets.js"
import type { ParsedLoadFolder } from "./folder.js"

const PLACES_SHOWN = 5

/** Места тела с учётными данными: по имени поля и по виду значения; просто случайное не считается. */
function placesOf(value: unknown, name: string, path: string): readonly string[] {
  if (typeof value === "string") {
    // Ссылка (`$inputs.password`) — не литерал.
    if (value.startsWith("$") || value.includes("{$")) return []
    const kind = secretKind(name, value, "json")
    return kind === "field" || kind === "shape" ? [path] : []
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => placesOf(item, name, `${path}/${index}`))
  if (!Predicate.isObject(value)) return []
  return Object.entries(value).flatMap(([key, item]) => placesOf(item, key, `${path}/${key}`))
}

export function literalSecretWarning({ workload }: ParsedLoadFolder): string | undefined {
  const found = workload.operations.flatMap(({ id, query, body }) => [
    ...Object.entries(query).flatMap(([name, value]) => placesOf(value, name, `${id} query ${name}`)),
    ...(body?.kind === "json" ? placesOf(body.value, "", `${id} body `) : []),
    ...(body?.kind === "urlencoded" || body?.kind === "multipart"
      ? (body.value as readonly Readonly<{ name: string; value?: unknown }>[]).flatMap((field) =>
          placesOf(field.value, field.name, `${id} form ${field.name}`),
        )
      : []),
  ])
  if (found.length === 0) return undefined
  const rest = found.length - PLACES_SHOWN
  return `literal_secret: credentials are written in the scenario: ${found.slice(0, PLACES_SHOWN).join(", ")}${rest > 0 ? `, +${rest}` : ""}. Make them secrets (load-format 6): a later version refuses them`
}
