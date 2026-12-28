// Поиск прогонов `/account/runs` (cabinet-layout, «Поиск»): разбор адреса без запросов к базе.

/** Не больше 10 тегов в фильтре — как у `GET /runs`. */
export const MAX_SEARCH_TAGS = 10

export type RunQuery = {
  /** Теги без повторов, в порядке адреса; прогон должен иметь каждый. */
  readonly tags: ReadonlyArray<string>
  /** Строка поиска как введена (обрезана); пустая — без поиска. */
  readonly q: string
  /** Номер из `q`: `R7`, `r7` или `7`. */
  readonly seq: number | null
}

/** Фильтр из адреса; лишние теги отбрасываются, номер — только из `q` вида `R7` или `7`. */
export function runQueryOf(params: URLSearchParams): RunQuery {
  const tags = [
    ...new Set(
      params
        .getAll("tag")
        .map((tag) => tag.trim())
        .filter((tag) => tag !== ""),
    ),
  ].slice(0, MAX_SEARCH_TAGS)
  const q = (params.get("q") ?? "").trim().slice(0, 120)
  const number = /^r?(\d{1,9})$/iu.exec(q)
  return { tags, q, seq: number === null ? null : Number(number[1]) }
}

/** Адрес поиска с этим фильтром: так им можно поделиться. */
export function searchHref(query: Pick<RunQuery, "tags" | "q">): string {
  const params = new URLSearchParams()
  for (const tag of query.tags) params.append("tag", tag)
  if (query.q !== "") params.set("q", query.q)
  const text = params.toString()
  return text === "" ? "/account/runs" : `/account/runs?${text}`
}

/** Образец LIKE для подстроки заголовка без учёта регистра: `%` и `_` экранируются `\`. */
export const likePattern = (q: string): string => `%${q.toLowerCase().replace(/[\\%_]/gu, (c) => `\\${c}`)}%`

/** Прогон, который нельзя выбрать для сравнения: он ещё идёт. */
export const selectable = (status: string): boolean => status !== "starting" && status !== "running"
