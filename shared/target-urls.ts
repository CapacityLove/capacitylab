// Адреса целей плана. Проверки хостов идут по этому списку, а не по `plan.targets`: там только первый адрес цели.
import type { LoadPlan } from "./load-plan"

export type Targeted = Readonly<{
  targets: Readonly<Record<string, string>>
  targetPools?: Readonly<Record<string, ReadonlyArray<Readonly<{ url: string; weight: number }>>>>
}>

/** Больше разных хостов один прогон не нагружает. */
export const MAX_TARGET_HOSTS = 8

/** Все адреса: у цели с `targetPools` — каждый из них. */
export const targetEntries = ({ targets, targetPools = {} }: Targeted): ReadonlyArray<readonly [string, string]> =>
  Object.entries({ ...targets, ...targetPools }).flatMap(([id, value]) =>
    typeof value === "string"
      ? [[id, value] as const]
      : [...new Set([...(targets[id] === undefined ? [] : [targets[id]]), ...value.map(({ url }) => url)])].map(
          (url) => [id, url] as const,
        ),
  )

export const targetUrls = (plan: Targeted): string[] => targetEntries(plan).map(([, url]) => url)

const DEFAULT_PORT: Readonly<Record<string, string>> = { "http:": "80", "ws:": "80", "https:": "443", "wss:": "443" }

/** ХОСТ:ПОРТ каждой цели, без повторов: так их называют движку ключом `--allow-target`. */
export const targetPlaces = (plan: Targeted): string[] => [
  ...new Set(
    targetUrls(plan).flatMap((url) => {
      const at = URL.parse(url)
      if (at === null || at.hostname === "") return []
      const port = at.port || DEFAULT_PORT[at.protocol]
      return [port === undefined ? at.hostname : `${at.hostname}:${port}`]
    }),
  ),
]

/** Почему план с несколькими адресами цели не пойдёт. */
export function targetPoolRefusal(plan: LoadPlan): string | undefined {
  const { targets, targetPools, endpoints } = plan
  if (targetPools === undefined) return undefined
  for (const [id, pool] of Object.entries(targetPools)) {
    if (!Object.hasOwn(targets, id)) return `balance: there is no target "${id}"`
    if (endpoints !== undefined && Object.hasOwn(endpoints, id)) return `balance: target "${id}" is not HTTP`
    if (pool[0]!.url !== targets[id]) return `balance: the first address of "${id}" must be its target`
  }
  const seen = new Set<string>()
  for (const { url } of Object.values(targetPools).flat()) {
    const at = URL.parse(url)?.origin
    if (at === undefined) return `balance: "${url}" is not an address`
    if (seen.has(at)) return `balance: ${at} is listed twice: give one entry a larger \`weight\``
    seen.add(at)
  }
  const hosts = new Set(targetUrls(plan).map((url) => URL.parse(url)?.host)).size
  return hosts > MAX_TARGET_HOSTS
    ? `balance: the run would load ${hosts} hosts, at most ${MAX_TARGET_HOSTS} in one run`
    : undefined
}
