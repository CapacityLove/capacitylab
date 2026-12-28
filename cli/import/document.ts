/** Поля блока `x-capacitylab-load` документа, которые собирают конвертеры: `hosts`, `dns`, `allowHosts`. */
import type { Capability } from "./capabilities.js"
import { isFields, type Fields } from "./limits.js"

export class DocumentBlock {
  readonly fields: Record<string, unknown> = {}

  /** Добавляет то, что дала строка таблицы; false — переносить нечего или рядом уже стоит другое значение. */
  carry(row: Capability, detail: Fields): boolean {
    const written = row.write?.(detail)
    return isFields(written) && this.add(written)
  }

  add(written: Fields): boolean {
    const known = (key: string) => (isFields(this.fields[key]) ? this.fields[key] : {})
    const clash = Object.entries(written).some(
      ([key, value]) =>
        isFields(value) &&
        Object.entries(value).some(
          ([name, item]) => known(key)[name] !== undefined && JSON.stringify(known(key)[name]) !== JSON.stringify(item),
        ),
    )
    if (clash) return false
    for (const [key, value] of Object.entries(written)) {
      if (isFields(value)) this.fields[key] = { ...known(key), ...value }
      else if (Array.isArray(value))
        this.fields[key] = [...new Set([...((this.fields[key] ?? []) as unknown[]), ...value])]
      else this.fields[key] = value
    }
    return true
  }
}
