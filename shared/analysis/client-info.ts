// Паспорт прогона: какой командой, движком и коммитом получены числа. Часть клиента приходит с запросом на прогон
// (`client`), остальное сервис и движок знают сами. Публичная ссылка части клиента не показывает.
import { Schema } from "effect"
import type { Summary } from "./summary"
import { ReportLinks } from "./links"

const line = (max: number) => Schema.String.check(Schema.isMaxLength(max))
export const CLIENT_SETTINGS_MAX = 32
export const CLIENT_SECRETS_MAX = 32
const NOTES_OFF_MAX = 64
/** Длина строки паспорта: команда, значение настройки, адрес сборки. */
export const CLIENT_LINE_MAX = 512
export const SETTING_SOURCES = ["flag", "profile", "readme", "default", "derived"] as const

export const ClientInfo = Schema.Struct({
  cli_version: line(64),
  /** Откуда запуск: терминал, CI, MCP или свой клиент API. */
  kind: Schema.optionalKey(Schema.Literals(["cli", "ci", "mcp", "api"])),
  /** Подкоманда и известные флаги; значения секретных — `***`. */
  command: line(CLIENT_LINE_MAX),
  settings: Schema.Array(
    Schema.Struct({ name: line(64), value: line(CLIENT_LINE_MAX), source: Schema.Literals(SETTING_SOURCES) }),
  ).check(Schema.isMaxLength(CLIENT_SETTINGS_MAX)),
  /** Имена секретов сценария, без значений. */
  secrets: Schema.optionalKey(Schema.Array(line(128)).check(Schema.isMaxLength(CLIENT_SECRETS_MAX))),
  /** Куда ведут ссылки отчёта и какие замечания выключены с причиной (LOAD/, `links` и `lint`). */
  links: Schema.optionalKey(ReportLinks),
  notes_off: Schema.optionalKey(
    Schema.Record(line(64), line(200)).check(
      Schema.makeFilter((off) => Object.keys(off).length <= NOTES_OFF_MAX || `At most ${NOTES_OFF_MAX} rules.`),
    ),
  ),
  ci: Schema.optionalKey(
    Schema.Struct({
      provider: Schema.Literals(["github", "gitlab", "jenkins", "git"]),
      url: Schema.optionalKey(line(CLIENT_LINE_MAX)),
      commit: Schema.optionalKey(line(64)),
      branch: Schema.optionalKey(line(256)),
      /** LOAD/ отличался от коммита. Нет поля — не отличался или узнать было нечем. */
      dirty: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
})
export type ClientInfo = typeof ClientInfo.Type

/** `2026-12-24 21:04:10–21:14:12 UTC`: начало и конец нагрузки, вторая дата — только если другая. */
function loadTime(summary: Pick<Summary, "started_at" | "ended_at">): string | undefined {
  if (summary.started_at === undefined) return undefined
  const [day, time] = clockOf(summary.started_at)
  if (summary.ended_at === undefined) return `${day} ${time} UTC`
  const [endDay, endTime] = clockOf(summary.ended_at)
  return `${day} ${time}–${endDay === day ? "" : `${endDay} `}${endTime} UTC`
}
const clockOf = (iso: string): [day: string, time: string] => [iso.slice(0, 10), iso.slice(11, 19)]

/** Зерно случайности и готовая команда, которая повторит те же паузы, моменты и строки. */
function seedText(seed: string | undefined, command: string | undefined): string | undefined {
  if (seed === undefined) return undefined
  if (command === undefined) return `${seed} (repeat the same random choices: --seed ${seed})`
  return `${seed} (repeat the same random choices: ${command.replace(/ --seed(?:=| )\S+/u, "")} --seed ${seed})`
}

/** Строки паспорта: имя и значение. Чего не знаем, того в списке нет. */
export function passportRows(input: {
  readonly summary: Pick<Summary, "engine" | "started_at" | "ended_at" | "seed"> | null
  readonly client?: ClientInfo | undefined
  /** Движок, на который сервис отдал прогон: сводка Go своей сборки не называет. */
  readonly engine?: { readonly name: string; readonly version: string } | undefined
}): Array<readonly [name: string, value: string]> {
  const { summary, client } = input
  const secrets = client?.secrets ?? []
  const engine = summary?.engine ?? (input.engine && { ...input.engine, commit: undefined })
  const time = summary === null ? undefined : loadTime(summary)
  const ci = client?.ci
  const commit = [ci?.branch, ci?.commit?.slice(0, 7)].filter((part) => part !== undefined).join(" @ ")
  const at = ci?.dirty === true ? `${commit} (LOAD/ edited after the commit)` : commit
  const rows: Array<readonly [string, string | undefined]> = [
    ["load", time],
    [
      "engine",
      engine === undefined
        ? undefined
        : `${engine.name} ${engine.version}${engine.commit === undefined ? "" : ` (${engine.commit.slice(0, 8)})`}`,
    ],
    ["cli", client?.cli_version],
    ["command", client?.command],
    ["seed", seedText(summary?.seed, client?.command)],
    ["settings", client?.settings.map(({ name, value, source }) => `${name} ${value} (${source})`).join(" · ")],
    [
      "build",
      ci === undefined ? undefined : [at, ci.url].filter((part) => part !== undefined && part !== "").join("  "),
    ],
    ["secrets", secrets.length === 0 ? undefined : `${secrets.join(", ")} (names only)`],
  ]
  return rows.flatMap(([name, value]) => (value === undefined || value === "" ? [] : [[name, value] as const]))
}
