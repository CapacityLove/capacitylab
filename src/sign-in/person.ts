// Кто вошёл: единственное место, где cookie становится человеком.
import { authOf, SESSION_COOKIE } from "./auth"
import { quiet } from "./quiet"

/** Вошедший человек: id из `auth_users` и доказанная почта. */
export type Person = { readonly userId: string; readonly email: string }

/** Значение cookie запроса; нет или пусто — null. */
export function cookieOf(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=")
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null
  }
  return null
}

/** Сессия из cookie: подпись, строка в D1 и срок проверяются на каждом запросе. */
export async function sessionOf(
  request: Request,
  env: Env,
): Promise<{ readonly person: Person; readonly token: string } | undefined> {
  const auth = authOf(env)
  const cookie = cookieOf(request, SESSION_COOKIE)
  if (auth === undefined || cookie === null) return undefined
  const found = await quiet("session_read", () =>
    auth.api.getSession({ headers: new Headers({ cookie: `${SESSION_COOKIE}=${cookie}` }) }),
  )
  if (found === null || !found.user.emailVerified) return undefined
  return { person: { userId: found.user.id, email: found.user.email }, token: found.session.token }
}

export const personOf = async (request: Request, env: Env): Promise<Person | undefined> =>
  (await sessionOf(request, env))?.person

export const erase = (name: string) => `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
export const eraseSession = erase(SESSION_COOKIE)
const NEXT_COOKIE = "__Host-capacitylab.next"
export const eraseReturn = erase(NEXT_COOKIE)

const RETURN_MAX = 2000
/** Куда вести после входа: только свои страницы человека, всё остальное — в кабинет. */
export function returnPathOf(raw: string, origin: string): string | undefined {
  if (raw.length > RETURN_MAX || !raw.startsWith("/") || !URL.canParse(raw, origin)) return undefined
  const url = new URL(raw, origin)
  if (url.origin !== origin) return undefined
  const own = url.pathname === "/account" || ["/account/", "/reports/", "/i/"].some((at) => url.pathname.startsWith(at))
  return own ? url.pathname + url.search : undefined
}

/** Адрес возврата — в cookie, а не в адресе входа: в нём бывает токен инвайта, и из ссылки его не подставить. */
export function returnCookie(path: string, origin: string): string {
  const own = returnPathOf(path, origin)
  return own === undefined
    ? eraseReturn
    : `${NEXT_COOKIE}=${encodeURIComponent(own)}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax`
}

export function returnPath(request: Request, origin: string): string {
  try {
    return returnPathOf(decodeURIComponent(cookieOf(request, NEXT_COOKIE) ?? ""), origin) ?? "/account"
  } catch {
    return "/account"
  }
}

/** Страница без входа: 303 на вход, который вернёт сюда же. */
export function toSignIn(request: Request, origin: string): Response {
  const url = new URL(request.url)
  return new Response(null, {
    status: 303,
    headers: {
      location: "/sign-in",
      "cache-control": "no-store",
      "set-cookie": returnCookie(url.pathname + url.search, origin),
    },
  })
}
