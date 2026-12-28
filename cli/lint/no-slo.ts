import { NO_SLO_FIX, NO_SLO_TEXT } from "../../shared/analysis/notes.js"
import type { Rule } from "./rule.js"

/** Профиль без порогов: прогон ничего не докажет. `stop: none` — решение автора; без профилей порог даёт команда. */
export const noSlo: Rule = ({ profiles, stop }) =>
  Object.entries(profiles ?? {}).flatMap(([name, profile]) =>
    profile.search !== undefined || profile.gate !== undefined || (profile.stop ?? stop) !== undefined
      ? []
      : [{ place: `profile ${name}`, message: `${NO_SLO_TEXT}; ${NO_SLO_FIX}` }],
  )
