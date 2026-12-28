import { describeRepeat, repeatPlace, repeatWarnings } from "../repeats.js"
import type { Rule } from "./rule.js"

/** Адрес повторяется: ответит кеш, а не приложение. */
export const cachedUrl: Rule = (folder) =>
  repeatWarnings(folder).map((warning) => ({ place: repeatPlace(warning), message: describeRepeat(warning) }))
