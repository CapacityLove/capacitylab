// Настройка Better Auth. Наружу её маршруты не открыты: их зовёт routes.ts, а
// `auth.handler` получает только возврат из Google и GitHub.
import { betterAuth, type ValidateUserInfoSource } from "better-auth"
import { isAPIError } from "better-auth/api"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { emailOTP } from "better-auth/plugins/email-otp"
import { eq } from "drizzle-orm"
import { authAccounts, authSessions, authUsers, authVerifications, dbOf } from "../db"
import { gitHubUserOf } from "./github"

/** `__Host-`: ни сессию, ни state не подложит другой поддомен. */
const COOKIE_PREFIX = "__Host-capacitylab"
export const SESSION_COOKIE = `${COOKIE_PREFIX}.session_token`
export const CODE_MINUTES = 10

/** Google отвечает за почту, только если это Gmail или домен Workspace (`hd`): остальным адресам он лишь когда-то писал. */
const googleOwnsEmail = (profile: Record<string, unknown> | undefined): boolean =>
  profile?.email_verified === true &&
  typeof profile.email === "string" &&
  (profile.email.toLowerCase().endsWith("@gmail.com") || (typeof profile.hd === "string" && profile.hd !== ""))

/**
 * Чьей почте верим для нового счёта и новой привязки. GitHub подтверждает адрес однажды и дальше за ним не следит:
 * вход его подтверждённой почтой в счёт с той же почтой — решение владельца.
 */
const provesEmail = (source: ValidateUserInfoSource, user: { readonly emailVerified?: unknown }): boolean =>
  source.oauth?.providerId === "github" ? user.emailVerified === true : googleOwnsEmail(source.oauth?.profile)

const codeOf = (args: ReadonlyArray<unknown>): string | undefined => {
  const code = args.find(isAPIError)?.body?.code
  return typeof code === "string" && /^[A-Za-z_]{1,60}$/.test(code) ? code : undefined
}

const build = (env: Env) => {
  const db = dbOf(env.DB)
  return betterAuth({
    baseURL: env.APP_ORIGIN,
    basePath: "/api/auth",
    secret: env.AUTH_SECRET,
    telemetry: { enabled: false },
    // Свои лимиты — limits.ts.
    rateLimit: { enabled: false },
    // Сообщения библиотеки и ошибки D1 содержат почту и токены: в лог идут только уровень и код.
    logger: {
      level: "error",
      log: (level, _message, ...args) =>
        console.error(JSON.stringify({ event: "sign_in_library", level, code: codeOf(args) })),
    },
    // `throw`: ошибка доходит до нас (quiet), а не печатается маршрутизатором библиотеки целиком.
    onAPIError: { errorURL: "/sign-in", throw: true },
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications },
    }),
    session: { expiresIn: 7 * 24 * 3600, disableSessionRefresh: true, cookieCache: { enabled: false } },
    account: { updateAccountOnSignIn: false, accountLinking: { enabled: true, trustedProviders: [] } },
    // `database.generateId` не задавать: со своим библиотека оставляет несколько живых кодов на одну почту.
    advanced: {
      useSecureCookies: false,
      cookiePrefix: COOKIE_PREFIX,
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "lax", path: "/" },
      // Сколько живёт строка state в D1; по умолчанию cookie вдвое короче, и вход с 2FA срывался бы.
      cookies: { state: { attributes: { maxAge: 600 } } },
    },
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        prompt: "select_account",
      },
      github: {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
        getUserInfo: gitHubUserOf,
      },
    },
    user: {
      // Новый пользователь и новая привязка — только с доказанной почтой; уже привязанный вход узнаётся по своему id.
      validateUserInfo: async ({ source, user }) =>
        source.method === "oauth" && source.action !== "sign-in" && !provesEmail(source, user)
          ? { error: "email_not_authoritative", errorDescription: "" }
          : undefined,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: { ...user, id: `user_${crypto.randomUUID().replaceAll("-", "")}`, name: "", image: null },
          }),
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: null,
              refreshToken: null,
              idToken: null,
              accessTokenExpiresAt: null,
              refreshTokenExpiresAt: null,
              scope: null,
            },
          }),
        },
      },
      session: {
        create: {
          // Новый вход отменяет просьбу об удалении до сессии: иначе cron удалил бы вошедшего. Не отменилась — входа нет.
          before: async (session) => {
            const kept = await db
              .update(authUsers)
              .set({ deleteRequestedAt: null })
              .where(eq(authUsers.id, session.userId))
              .returning({ id: authUsers.id })
            if (kept.length === 0) throw new Error("the user is gone")
            return { data: { ...session, ipAddress: null, userAgent: null } }
          },
        },
      },
    },
    plugins: [
      emailOTP({
        otpLength: 8,
        expiresIn: CODE_MINUTES * 60,
        allowedAttempts: 3,
        storeOTP: "encrypted",
        // Код берём из createVerificationOTP и шлём сами (letter.ts): здесь сбой письма библиотека скрыла бы.
        sendVerificationOTP: async () => {
          throw new Error("letters are sent by letter.ts")
        },
      }),
    ],
  })
}

export type Auth = ReturnType<typeof build>

const built = new WeakMap<Env, Auth>()

/** Вход этого Worker; undefined — секрета нет: библиотека взяла бы общеизвестный, поэтому входа нет совсем. */
export function authOf(env: Env): Auth | undefined {
  if (!env.AUTH_SECRET || !env.GOOGLE_CLIENT_SECRET || !env.GITHUB_CLIENT_SECRET) return undefined
  let auth = built.get(env)
  if (auth === undefined) {
    auth = build(env)
    built.set(env, auth)
  }
  return auth
}
