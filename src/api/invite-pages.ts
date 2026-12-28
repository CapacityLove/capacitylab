// Инвайт без входа: страница ссылки, проверка доменов, smoke и окна гостя этого браузера.
import { HttpError, sha256Hex } from "../http"
import { InviteKey, inviteUsableAt } from "../../shared/credits"
import {
  domainTarget,
  domainTargets,
  guestCookie,
  guestSecretOf,
  lastGuestSmoke,
  smokeProofs,
  smokeRequest,
  stillGuest,
  tookInvite,
  type DomainListProblem,
} from "../guest"
import { renderInviteMarkdown, type HostView, type InvitePage } from "../invite"
import { renderInviteHtml } from "../ui/invite"
import type { ProofResult } from "../proof"
import { canonicalHost, clearWindows, parseWindows, setWindows, windowHost, windowsOf } from "../windows"
import { MAX_WINDOWS, WindowInput } from "../../shared/requests"
import { Schema } from "effect"
import { createRun } from "../run-launch"
import { hardLimitsOf } from "../rules"
import { INVITE_CSP, htmlHeaders } from "../ui/headers"
import { langOf } from "../ui/i18n"
import { MIN_INVITE_TOKEN_LENGTH, keyOfToken, requireSameOrigin, type Deps, type Key } from "./context"
import { guestAccount } from "./claim"
import { issuingSecret } from "./account-model"

/** Гость этого браузера: ключ по секрету из cookie, ещё не привязанный к человеку. */
async function guestKey(deps: Deps["Service"]): Promise<Key | null> {
  const { request, db, now, defer } = deps
  const secret = guestSecretOf(request)
  if (secret === null) return null
  const key = await keyOfToken({ db, now, defer }, secret, "runs:write").catch((error: unknown) => {
    if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return null
    throw error
  })
  return stillGuest(db, key)
}

/**
 * Инвайт ведёт модель (credits/src/Invite). Страница — только у действующего, иначе 404, как у несуществующей;
 * кончившийся инвайт видит лишь гость, который его взял (в журнале его счёта — начисление `invite:<id>`).
 */
async function inviteFor(deps: Deps["Service"], token: string, guest: Key | null) {
  const { db, now } = deps
  const invite =
    token.length < MIN_INVITE_TOKEN_LENGTH
      ? null
      : await deps.credits.inviteCard({ key: InviteKey.make(await sha256Hex(token)) })
  if (invite !== null && inviteUsableAt(invite, now)) return invite
  if (invite !== null && guest !== null && (await tookInvite(db, guest.id, invite.inviteId))) return invite
  throw new HttpError(404, "not_found", "Page not found.")
}

const invitePage = (status: number, page: InvitePage, cookie?: string) => {
  const headers = new Headers(htmlHeaders({ "content-security-policy": INVITE_CSP }))
  if (cookie !== undefined) headers.append("set-cookie", cookie)
  return new Response(renderInviteHtml(page), { status, headers })
}
const seeOther = (location: string, cookie?: string) => {
  const headers = new Headers({ location, "cache-control": "no-store" })
  if (cookie !== undefined) headers.append("set-cookie", cookie)
  return new Response(null, { status: 303, headers })
}

/** Строки хостов: адрес для smoke, сохранённые окна и проверка строки: `proofs` этого запроса, иначе — от smoke гостя. */
async function hostViews(
  deps: Deps["Service"],
  targets: ReadonlyArray<URL>,
  guest: Key | null,
  proofs?: ReadonlyArray<ProofResult>,
): Promise<HostView[]> {
  const { db, now } = deps
  const saved = guest === null ? [] : await windowsOf(db, guest.id, now)
  const smoked = guest === null || proofs !== undefined ? undefined : await smokeProofs(db, guest.id)
  return targets.map((url, index) => {
    const windows = saved.find((row) => row.host === canonicalHost(url.hostname))
    const method = smoked?.get(url.host)
    const proof = method === undefined ? proofs?.[index] : { ok: true as const, method }
    return {
      origin: url.origin,
      url: url.href,
      ...(proof === undefined ? {} : { proof }),
      ...(windows === undefined ? {} : { windows: { tz: windows.tz, windows: windows.windows } }),
    }
  })
}

/** Строки доменов из формы (`d`, по полю на строку), как их ввели. */
const formDomains = (form: FormData | null): string[] =>
  (form?.getAll("d") ?? []).map((value) => (typeof value === "string" ? value.trim() : ""))
/** Хосты доменов — в адресе страницы после переадресации; сервер их не хранит. */
const backTo = (token: string, targets: ReadonlyArray<URL>) =>
  `/i/${token}?${new URLSearchParams(targets.map((url) => ["d", url.host]))}`
const hostsOf = (targets: ReadonlyArray<URL>) => targets.map((url) => url.host)
/** Годные домены списка без отказа: для строк хостов, когда список целиком не проверяется. */
const validOf = (rows: ReadonlyArray<string>): ReadonlyArray<URL> => {
  const listed = domainTargets(rows)
  return Array.isArray(listed)
    ? listed
    : rows.map(domainTarget).filter((target): target is URL => typeof target !== "string")
}

async function guestPage(deps: Deps["Service"], token: string, guest: Key | null) {
  const invite = await inviteFor(deps, token, guest)
  return { invite, token, lang: langOf(deps.request), guestKeyId: guest?.id ?? null }
}

/**
 * «Продолжить», «Обновить» и «+»: «+» — та же страница с пустой строкой, без проверок и без счёта; без гостя —
 * гостевой счёт под инвайт и строка подтверждения; гость — проверка строки на каждом хосте тем же Prover,
 * что прогоны. Ничего не хранится.
 */
export async function checkDomains(deps: Deps["Service"], token: string): Promise<Response> {
  const { request, db, origins, now } = deps
  requireSameOrigin(request, origins.app)
  const guest = await guestKey(deps)
  const base = await guestPage(deps, token, guest)
  const form = await request.formData().catch(() => null)
  const rows = formDomains(form)
  if (form?.get("add") === "1") {
    const kept = rows.filter((row) => row !== "")
    return invitePage(200, {
      ...base,
      domains: [...kept, ""],
      hosts: guest === null ? [] : await hostViews(deps, validOf(kept), guest),
    })
  }
  const targets = domainTargets(rows)
  if (!Array.isArray(targets))
    return invitePage(400, { ...base, domains: rows, hosts: [], problem: targets as DomainListProblem })
  if (guest === null) {
    const created = await issuingSecret(guestAccount(db, deps.credits, token, now))
    return seeOther(backTo(token, targets), guestCookie(created.secret))
  }
  const proofs = await Promise.all(targets.map((url) => deps.prove(url.origin, guest.id)))
  const smoke = await lastGuestSmoke(db, deps.env.REPORTS, guest.id)
  return invitePage(200, {
    ...base,
    domains: hostsOf(targets),
    hosts: await hostViews(deps, targets, guest, proofs),
    ...(smoke === undefined ? {} : { smoke }),
  })
}

/** Smoke одного домена списка: проверка строки и прогон одного GET в корень на счёт гостя, тем же createRun, что POST /runs. */
export async function startGuestSmoke(deps: Deps["Service"], token: string): Promise<Response> {
  const { request, env, db, origins, now } = deps
  requireSameOrigin(request, origins.app)
  const guest = await guestKey(deps)
  const base = await guestPage(deps, token, guest)
  const form = await request.formData().catch(() => null)
  const rows = formDomains(form)
  const field = form?.get("host")
  const target = domainTarget(typeof field === "string" ? field : (rows[0] ?? ""))
  const listed = validOf(rows)
  if (typeof target === "string")
    return invitePage(400, {
      ...base,
      domains: rows,
      hosts: await hostViews(deps, listed, guest),
      problem: { problem: target, line: 1 },
    })
  const targets = listed.length === 0 ? [target] : listed
  if (guest === null) {
    const created = await issuingSecret(guestAccount(db, deps.credits, token, now))
    return seeOther(backTo(token, targets), guestCookie(created.secret))
  }
  try {
    await createRun({
      env,
      launcher: deps.launcher,
      credits: deps.credits,
      prove: deps.prove,
      key: guest,
      hard: hardLimitsOf(env),
      idempotencyKey: `guest-smoke:${crypto.randomUUID()}`,
      request: await smokeRequest(target),
      origin: origins.api,
      now,
    })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    const hosts = await hostViews(deps, targets, guest)
    const checked =
      error.code === "host_not_allowed"
        ? (error.details.checked as ReadonlyArray<{ file: string; dns: string }> | undefined)?.[0]
        : undefined
    if (checked === undefined)
      return invitePage(error.status, { ...base, domains: hostsOf(targets), hosts, refusal: error.message })
    const marked = hosts.map((host) =>
      host.origin === target.origin
        ? { ...host, proof: { ok: false as const, file: checked.file, dns: checked.dns } }
        : host,
    )
    return invitePage(error.status, { ...base, domains: hostsOf(targets), hosts: marked })
  }
  return seeOther(backTo(token, targets))
}

/** Окна прода из окна «Прод»: та же проверка и запись, что PUT /me/windows/:host, на счёт гостя; все строки пусты — снять. */
export async function saveGuestWindows(deps: Deps["Service"], token: string): Promise<Response> {
  const { request, db, origins, now } = deps
  requireSameOrigin(request, origins.app)
  const guest = await guestKey(deps)
  if (guest === null)
    throw new HttpError(
      403,
      "guest_required",
      "Windows are saved for the guest account of this browser: enter a domain first.",
    )
  const base = await guestPage(deps, token, guest)
  const form = await request.formData().catch(() => null)
  const targets = validOf(formDomains(form))
  const text = (name: string) =>
    (form?.getAll(name) ?? []).map((value) => (typeof value === "string" ? value.trim() : ""))
  const [days, from, to] = [text("days"), text("from"), text("to")]
  const rows = days
    .map((day, index) => ({ days: day, from: from[index] ?? "", to: to[index] ?? "" }))
    .filter((row) => row.days !== "" || row.from !== "" || row.to !== "")
  try {
    const host = windowHost(String(form?.get("host") ?? ""))
    if (rows.length === 0) await clearWindows(db, guest.id, host)
    else {
      const tz = String(form?.get("tz") ?? "").trim()
      const input = Schema.decodeUnknownSync(WindowInput)({ ...(tz === "" ? {} : { tz }), windows: rows })
      await setWindows(db, guest.id, host, parseWindows(input), now)
    }
  } catch (error) {
    const message =
      error instanceof HttpError
        ? error.message
        : Schema.isSchemaError(error)
          ? `At most ${MAX_WINDOWS} windows.`
          : undefined
    if (message === undefined) throw error
    return invitePage(400, {
      ...base,
      domains: hostsOf(targets),
      hosts: await hostViews(deps, targets, guest),
      refusal: message,
    })
  }
  return seeOther(backTo(token, targets))
}

/** Непубличная инвайт-ссылка (/i/:token, /i/:token.md): агенту — Markdown, человеку — домены, окна и smoke без входа. */
export async function invitePageOf(deps: Deps["Service"], rawSegment: string): Promise<Response> {
  const { request, db, origins } = deps
  const wantsMdSuffix = rawSegment.endsWith(".md")
  const token = wantsMdSuffix ? rawSegment.slice(0, -3) : rawSegment
  const accept = (request.headers.get("accept") ?? "").toLowerCase()
  const serveMarkdown = wantsMdSuffix || accept.includes("text/markdown") || !accept.includes("text/html")
  if (serveMarkdown) {
    const invite = await inviteFor(deps, token, null)
    return new Response(renderInviteMarkdown(invite, token, origins.app), {
      headers: {
        "cache-control": "no-store, no-transform",
        "x-robots-tag": "noindex, nofollow",
        "referrer-policy": "no-referrer",
        "content-type": "text/markdown; charset=utf-8",
      },
    })
  }
  const guest = await guestKey(deps)
  const base = await guestPage(deps, token, guest)
  const targets = validOf(new URL(request.url).searchParams.getAll("d"))
  const smoke = guest === null ? undefined : await lastGuestSmoke(db, deps.env.REPORTS, guest.id)
  return invitePage(200, {
    ...base,
    domains: hostsOf(targets),
    hosts: await hostViews(deps, targets, guest),
    ...(smoke === undefined ? {} : { smoke }),
  })
}
