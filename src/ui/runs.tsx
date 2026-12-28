// Поиск прогонов `/account/runs` (cabinet-layout, «Поиск»): фильтр в адресе, теги ключа с числом,
// таблица без цен и выбор двух прогонов для сравнения. Без JS выбор — форма GET /account/compare.
import { formatRecent } from "../../shared/views/time"
import { searchHref, selectable, type RunQuery } from "../../shared/views/search"
import { Icon } from "./icon"
import { t, type Lang, type Word } from "./i18n"
import { Layout, page } from "./layout"
import { STATUS_ICON, type ShellView } from "./nav"

export type SearchRow = {
  readonly id: string
  readonly label: string
  readonly title: string | null
  readonly tags: ReadonlyArray<string>
  readonly status: "starting" | "running" | "done" | "failed" | "stopped"
  readonly createdAt: number
  readonly shared?: boolean
  readonly ownMachine?: boolean
}

export type SearchView = {
  readonly query: RunQuery
  readonly rows: ReadonlyArray<SearchRow>
  readonly keyTags: ReadonlyArray<{ readonly tag: string; readonly runs: number }>
  /** «Сейчас» запроса: «сегодня 15:12», «вчера», иначе дата. */
  readonly now: number
}

export function searchPage(lang: Lang, view: SearchView, shell: ShellView): string {
  const { query } = view
  return page(
    <Layout lang={lang} title={t(lang, "searchTitle")} shell={shell}>
      <header class="search-head">
        <h1>{t(lang, "searchTitle")}</h1>
        {view.rows.length === 0 ? null : (
          <p class="compare-bar">
            <button
              type="submit"
              form="compare-runs"
              class="success-button"
              data-compare-button
              data-and={lang === "ru" ? "и" : "and"}
            >
              <Icon name="git-compare" size={16} /> <span data-compare-word>{t(lang, "compareTwo")}</span>
            </button>
            <span class="muted" data-compare-hint hidden>
              {t(lang, "pickOneMore")}
            </span>
          </p>
        )}
      </header>
      <form method="get" action="/account/runs" role="search" class="search">
        <Icon name="search" size={16} />
        {query.tags.map((tag) => (
          <span class="tag tag-on">
            {tag}
            <input type="hidden" name="tag" value={tag} />
            <a
              href={searchHref({ tags: query.tags.filter((other) => other !== tag), q: query.q })}
              aria-label={`${t(lang, "removeTag")} ${tag}`}
            >
              <Icon name="x" size={14} />
            </a>
          </span>
        ))}
        <input
          type="search"
          name="q"
          value={query.q}
          placeholder={t(lang, "searchPlaceholder")}
          aria-label={t(lang, "searchTitle")}
        />
      </form>
      {view.keyTags.length === 0 ? null : (
        <p class="tags">
          {view.keyTags.map(({ tag, runs }) => (
            <a
              class="tag"
              href={searchHref({ tags: query.tags.includes(tag) ? query.tags : [...query.tags, tag], q: query.q })}
            >
              {tag} <span class="muted">{runs}</span>
            </a>
          ))}
        </p>
      )}
      {view.rows.length === 0 ? (
        <p class="muted">{t(lang, "noRunsFound")}</p>
      ) : (
        <form method="get" action="/account/compare" id="compare-runs" data-compare>
          <div class="table-scroll">
            <table class="runs">
              <caption class="tz">{shell.tz ?? "UTC"}</caption>
              <thead>
                <tr>
                  <th />
                  <th>{t(lang, "runCol")}</th>
                  <th>{t(lang, "tagsCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "whenCol")}</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((row) => (
                  <tr>
                    <td>
                      <input
                        type="checkbox"
                        name="run"
                        value={row.id}
                        data-label={row.label}
                        data-created={String(row.createdAt)}
                        disabled={!selectable(row.status)}
                        aria-label={row.label}
                      />
                    </td>
                    <td class="run-title">
                      <a href={`/account/runs/${encodeURIComponent(row.id)}`} title={row.title ?? undefined}>
                        {row.title === null ? row.label : `${row.label} · ${row.title}`}
                      </a>
                      {row.shared === true ? (
                        <>
                          {" "}
                          <span class="tag shared-badge">{t(lang, "sharedBadge")}</span>
                        </>
                      ) : null}
                      {row.ownMachine === true ? (
                        <>
                          {" "}
                          <span class="tag shared-badge">{t(lang, "ownMachine")}</span>
                        </>
                      ) : null}
                    </td>
                    <td>
                      {row.tags.map((tag) => (
                        <a class="tag" href={searchHref({ tags: [tag], q: "" })}>
                          {tag}
                        </a>
                      ))}
                    </td>
                    <td>
                      <span class="status">
                        <Icon name={STATUS_ICON[row.status].name} color={STATUS_ICON[row.status].color} size={16} />{" "}
                        {t(lang, `st_${row.status}` as Word)}
                      </span>
                    </td>
                    <td class="when">{formatRecent(row.createdAt, shell.tz ?? "UTC", lang, view.now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </form>
      )}
    </Layout>,
  )
}
