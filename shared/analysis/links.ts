// Ссылки из отчёта в трассировку и журналы клиента (report.trace-link): шаблоны `x-capacitylab-load.links`.
// Ведут во внутренние системы, поэтому на публичной странице их нет. Секретов среди подстановок нет.
import { Schema } from "effect"

export const LINK_CHARACTERS = 1024
const VARIABLES = ["trace_id", "run_id", "step", "stage", "from", "to"] as const
type LinkValues = Readonly<Partial<Record<(typeof VARIABLES)[number], string | number>>>
const PLACE = /\{([^{}]*)\}/gu

/** Чем шаблон плох; хороший — undefined. */
export function linkIssue(template: string): string | undefined {
  if (template.length > LINK_CHARACTERS) return `A link is at most ${LINK_CHARACTERS} characters`
  // Адрес сервера пишется целиком: подстановка или пароль в нём увели бы ссылку на чужой хост.
  if (!/^https:\/\/[^/?#{}@\s\\]+(?:[/?#]|$)/u.test(template) || !URL.canParse(template.replaceAll(PLACE, "x")))
    return "A link is an https address with its host written out, such as https://tempo.example.com/trace/{trace_id}"
  const unknown = [...template.matchAll(PLACE)].find(([, name]) => !VARIABLES.some((known) => known === name))
  if (unknown !== undefined)
    return `Unknown {${unknown[1]}} in a link. Known: ${VARIABLES.map((name) => `{${name}}`).join(" ")}`
  return /[{}]/u.test(template.replaceAll(PLACE, "")) ? "A brace in a link has no pair" : undefined
}

const template = Schema.String.check(Schema.makeFilter((value: string) => linkIssue(value) ?? true))
export const ReportLinks = Schema.Struct({
  trace: Schema.optionalKey(template),
  logs: Schema.optionalKey(template),
})
export type ReportLinks = typeof ReportLinks.Type

/** Адрес по шаблону; нет значения для подстановки — ссылки нет. */
export function fillLink(link: string | undefined, values: LinkValues): string | undefined {
  if (link === undefined) return undefined
  const used = [...link.matchAll(PLACE)].map(([, name]) => name as (typeof VARIABLES)[number])
  return used.some((name) => values[name] === undefined)
    ? undefined
    : link.replaceAll(PLACE, (_, name: (typeof VARIABLES)[number]) => encodeURIComponent(String(values[name])))
}
