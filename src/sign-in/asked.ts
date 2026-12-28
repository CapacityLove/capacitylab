// Код принимает только браузер, который его запросил: иначе знающий почту тремя неверными кодами сжигал бы чужой код.
import { constantTimeEqual, makeSignature } from "better-auth/crypto"
import { CODE_MINUTES } from "./auth"
import type { SignInEmail } from "./email"
import { cookieOf, erase } from "./person"

const ASKED_COOKIE = "__Host-capacitylab.asked"
export const eraseAsked = erase(ASKED_COOKIE)

const sign = (env: Env, email: SignInEmail, until: string) =>
  makeSignature(`sign-in-code:${until}:${email}`, env.AUTH_SECRET)

export async function askedCookie(env: Env, email: SignInEmail, now: number): Promise<string> {
  const until = String(now + CODE_MINUTES * 60_000)
  const value = encodeURIComponent(`${until}.${await sign(env, email, until)}`)
  return `${ASKED_COOKIE}=${value}; Path=/; Max-Age=${CODE_MINUTES * 60}; HttpOnly; Secure; SameSite=Lax`
}

export async function askedHere(request: Request, env: Env, email: SignInEmail, now: number): Promise<boolean> {
  // Значение ставим сами, и `encodeURIComponent` кодирует в нём только `+`, `/` и `=`.
  const [, until, signature] = /^(\d{1,15})\.([\w%-]+)$/.exec(cookieOf(request, ASKED_COOKIE) ?? "") ?? []
  if (until === undefined || signature === undefined || Number(until) < now) return false
  return constantTimeEqual(signature, encodeURIComponent(await sign(env, email, until)))
}
