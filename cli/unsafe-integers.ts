// Целые больше 2^53 из YAML и JSON теряют последние цифры ещё при чтении: об этом только предупреждаем (#784).
import type { ParsedLoadFolder } from "./folder.js"

/** Первое целое вне безопасного диапазона и путь к нему. */
function firstUnsafe(value: unknown, path: string): string | undefined {
  if (typeof value === "number")
    return Number.isInteger(value) && !Number.isSafeInteger(value) ? `${path} (read as ${value})` : undefined
  if (typeof value !== "object" || value === null) return undefined
  for (const [key, item] of Object.entries(value)) {
    const found = firstUnsafe(item, path === "" ? key : `${path}.${key}`)
    if (found !== undefined) return found
  }
  return undefined
}

/** Предупреждение `check`, `compile` и `run`, если такое число есть в сценарии или в данных. */
export function unsafeIntegerWarning(folder: ParsedLoadFolder): string | undefined {
  const found = firstUnsafe(folder.workload, "") ?? firstUnsafe(folder.parsedData, "data")
  return found === undefined
    ? undefined
    : `an integer above 2^53 loses its last digits when LOAD/ is read, so the requests carry another number: ${found}. Quote it or keep it in a CSV column.`
}
