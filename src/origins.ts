// Два адреса одного Worker: API для CLI, агентов и машин и страницы для людей.
import { HttpError } from "./http"

export type Origins = { readonly api: string; readonly app: string }

export const originsOf = (env: Env): Origins => ({ api: env.API_ORIGIN, app: env.APP_ORIGIN })

/** Первая часть адресов для людей; `api` здесь — возврат из Google и GitHub (`/api/auth/callback/*`). */
const PAGES: ReadonlySet<string> = new Set(["account", "sign-in", "api", "reports", "s", "i"])

/**
 * Ответ запросу, который пришёл не на свой адрес; undefined — адрес верный. Ссылки на страницы, выданные до переезда
 * с адреса API, ведут на новый адрес. Отчёт по ключу отдаёт и API: при переходе на другой хост клиенты ключ теряют.
 */
export function misplaced(request: Request, origins: Origins): Response | undefined {
  const url = new URL(request.url)
  const [api, app] = [new URL(origins.api).host, new URL(origins.app).host]
  if (api === app) return undefined
  const first = url.pathname.split("/").find((part) => part !== "")
  const reads = request.method === "GET" || request.method === "HEAD"
  if (url.host === app) {
    if (first === undefined && reads) return moved(`${origins.app}/account`, 302)
    if (first !== undefined && PAGES.has(first)) return undefined
    throw new HttpError(404, "not_found", `The API is at ${origins.api}; see https://capacitylab.dev/docs/api.md.`)
  }
  if (first === undefined || !PAGES.has(first) || request.headers.has("authorization")) return undefined
  if (!reads) throw new HttpError(404, "not_found", `This page is at ${origins.app} now.`)
  return moved(origins.app + url.pathname + url.search, 301)
}

const moved = (location: string, status: 301 | 302) =>
  new Response(null, { status, headers: { location, "cache-control": "no-store" } })
