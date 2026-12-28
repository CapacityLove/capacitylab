// Маршруты входа: страница, код на почту, Google, GitHub, выход. Список закрытый: новая версия
// библиотеки не откроет новый адрес сама.
import { isAPIError } from "better-auth/api"
import { eq } from "drizzle-orm"
import { requireSameOrigin, type Deps } from "../api/context"
import { authSessions, type Db } from "../db"
import { HttpError } from "../http"
import { htmlHeaders, signInHeaders } from "../ui/headers"
import { langOf, t, type Lang } from "../ui/i18n"
import { refusalPage } from "../ui/plans"
import { signInPage, type SignInProblem, type SignInView } from "../ui/sign-in"
import { askedCookie, askedHere, eraseAsked } from "./asked"
import { authOf, type Auth } from "./auth"
import { signInEmailOf, type SignInEmail } from "./email"
import { sendCode } from "./letter"
import { codeAllowed } from "./limits"
import { eraseReturn, eraseSession, personOf, returnPath, sessionOf } from "./person"
import { quiet } from "./quiet"

type Service = Deps["Service"]

/** Страница с формой входа; `extra` — cookie адреса возврата или запрошенного кода. */
export const signInResponse = (lang: Lang, view: SignInView, status = 200, extra: Record<string, string> = {}) =>
  new Response(signInPage(lang, view), { status, headers: { ...signInHeaders(), ...extra } })

const unavailable = (lang: Lang) => signInResponse(lang, { step: "email", problem: "unavailable" }, 503)

/** 303 туда, откуда человек пришёл входить; cookie библиотеки добавляются к ответу. */
function onward(request: Request, origin: string, cookies: ReadonlyArray<string> = []): Response {
  const headers = new Headers({ location: returnPath(request, origin), "cache-control": "no-store" })
  for (const cookie of [...cookies, eraseReturn]) headers.append("set-cookie", cookie)
  return new Response(null, { status: 303, headers })
}

/** Коды ошибок возврата из Google и GitHub, у которых своё объяснение; остальные — «не вышло». Текст из адреса не показываем. */
const problemOf = (error: string | null): SignInProblem | undefined =>
  error === null ? undefined : error === "email_not_authoritative" ? "socialEmail" : "social"

const formEmail = async (request: Request): Promise<{ form: FormData; email: SignInEmail | undefined }> => {
  const form = await request.formData().catch(() => new FormData())
  const raw = form.get("email")
  return { form, email: typeof raw === "string" ? signInEmailOf(raw) : undefined }
}

async function codePost(deps: Service, auth: Auth, lang: Lang): Promise<Response> {
  const { request, env, db, now } = deps
  const { email } = await formEmail(request)
  if (email === undefined) return signInResponse(lang, { step: "email", problem: "email" }, 400)
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
  const allowed = await quiet("sign_in_limit", () => codeAllowed(db, { ip, email }, now))
  if (allowed === "person") return signInResponse(lang, { step: "email", problem: "tooMany" }, 429)
  if (allowed === "service") {
    console.error(JSON.stringify({ event: "sign_in_codes_exhausted" }))
    return unavailable(lang)
  }
  const code = await quiet("sign_in_code", () => auth.api.createVerificationOTP({ body: { email, type: "sign-in" } }))
  if (!(await sendCode(env, lang, email, code))) return unavailable(lang)
  return signInResponse(lang, { step: "code", email }, 200, { "set-cookie": await askedCookie(env, email, now) })
}

async function verifyPost(deps: Service, auth: Auth, lang: Lang): Promise<Response> {
  const { form, email } = await formEmail(deps.request)
  if (email === undefined) return signInResponse(lang, { step: "email", problem: "email" }, 400)
  const wrong = () => signInResponse(lang, { step: "code", email, problem: "code" }, 400)
  const otp = String(form.get("code") ?? "").replace(/\s/g, "")
  if (!/^\d{8}$/.test(otp) || !(await askedHere(deps.request, deps.env, email, deps.now))) return wrong()
  const cookies = await quiet("sign_in_verify", async () => {
    try {
      const { headers } = await auth.api.signInEmailOTP({ body: { email, otp }, returnHeaders: true })
      return headers.getSetCookie()
    } catch (error) {
      if (isAPIError(error) && error.statusCode < 500) return undefined
      throw error
    }
  })
  return cookies === undefined ? wrong() : onward(deps.request, deps.origins.app, [...cookies, eraseAsked])
}

async function socialPost(auth: Auth, provider: "google" | "github"): Promise<Response> {
  const { headers, response } = await quiet(`sign_in_${provider}`, () =>
    auth.api.signInSocial({
      body: { provider, callbackURL: "/sign-in", errorCallbackURL: "/sign-in" },
      returnHeaders: true,
    }),
  )
  if (response.url === undefined) throw new Error(`sign_in_${provider}_without_url`)
  const answer = new Headers({ location: response.url, "cache-control": "no-store" })
  for (const cookie of headers.getSetCookie()) answer.append("set-cookie", cookie)
  return new Response(null, { status: 303, headers: answer })
}

async function socialCallback(deps: Service, auth: Auth): Promise<Response> {
  const response = await quiet("sign_in_callback", () => auth.handler(deps.request))
  // Ответ не перенаправление — сбой внутри библиотеки: её тело человеку не показываем.
  if (response.status < 300 || response.status > 399) throw new Error("sign_in_callback_failed")
  const headers = new Headers(response.headers)
  headers.set("cache-control", "no-store")
  headers.set("referrer-policy", "no-referrer")
  return new Response(null, { status: 303, headers })
}

/** Сбой входа — страница 503 без подробностей; отказ (403 чужого Origin) идёт дальше. */
async function orUnavailable(lang: Lang, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof HttpError) throw error
    console.error(JSON.stringify({ event: "sign_in_failed", step: error instanceof Error ? error.message : undefined }))
    return unavailable(lang)
  }
}

/** Ответ на адрес входа или undefined, если адрес не его. */
export async function signInRoutes(deps: Service): Promise<Response | undefined> {
  const { request, env, origins } = deps
  const { pathname, searchParams } = new URL(request.url)
  const route = `${request.method} ${pathname}`
  const lang = langOf(request)
  const withAuth = (work: (auth: Auth) => Promise<Response>) => {
    if (request.method === "POST") requireSameOrigin(request, origins.app)
    const auth = authOf(env)
    return auth === undefined ? unavailable(lang) : orUnavailable(lang, () => work(auth))
  }
  switch (route) {
    case "GET /sign-in":
      return withAuth(async () =>
        (await personOf(request, env)) === undefined
          ? signInResponse(lang, { step: "email", problem: problemOf(searchParams.get("error")) })
          : onward(request, origins.app),
      )
    case "POST /sign-in/code":
      return withAuth((auth) => codePost(deps, auth, lang))
    case "POST /sign-in/verify":
      return withAuth((auth) => verifyPost(deps, auth, lang))
    case "POST /sign-in/google":
      return withAuth((auth) => socialPost(auth, "google"))
    case "POST /sign-in/github":
      return withAuth((auth) => socialPost(auth, "github"))
    case "GET /api/auth/callback/google":
    case "GET /api/auth/callback/github":
      return withAuth((auth) => socialCallback(deps, auth))
    case "POST /account/sign-out":
      requireSameOrigin(request, origins.app)
      return signOut(deps, lang)
    default:
      return undefined
  }
}

/** Выход своим запросом: библиотека при сбое D1 ответила бы успехом, а скопированная cookie продолжила бы работать. */
async function signOut(deps: { request: Request; env: Env; db: Db }, lang: Lang): Promise<Response> {
  try {
    const session = await sessionOf(deps.request, deps.env)
    if (session !== undefined)
      await quiet("sign_out", () => deps.db.delete(authSessions).where(eq(authSessions.token, session.token)))
  } catch (error) {
    console.error(
      JSON.stringify({ event: "sign_out_failed", step: error instanceof Error ? error.message : undefined }),
    )
    return new Response(refusalPage(lang, t(lang, "signOutFailed"), "/account"), {
      status: 503,
      headers: htmlHeaders(),
    })
  }
  return new Response(null, {
    status: 303,
    headers: { location: "/sign-in", "cache-control": "no-store", "set-cookie": eraseSession },
  })
}
