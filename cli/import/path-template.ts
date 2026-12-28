/** Шаблон пути: какие сегменты — идентификаторы. Общий для записей браузера и журналов доступа. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const HEX = /^(?=.*\d)[0-9a-f]{8,}$/iu
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T_ ].*)?$/u

export const isUuid = (text: string): boolean => UUID.test(text)
export const isDate = (text: string): boolean => DATE.test(text)

/** Сегмент из цифр, UUID, hex от восьми символов или дата: другое значение — тот же запрос. */
export const isIdSegment = (segment: string): boolean =>
  /^\d+$/u.test(segment) || UUID.test(segment) || HEX.test(segment) || DATE.test(segment)

/** `/orders/42/items` → `/orders/{id}/items`. */
export const templatePath = (path: string): string =>
  path
    .split("/")
    .map((segment) => (isIdSegment(segment) ? "{id}" : segment))
    .join("/")
