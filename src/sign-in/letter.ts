// Письмо с кодом входа. Без ссылок: их открывают почтовые сканеры.
import type { Lang } from "../ui/i18n"
import { CODE_MINUTES } from "./auth"
import type { SignInEmail } from "./email"

const FROM = { email: "login@capacitylab.dev", name: "CapacityLab" }

const LETTER = {
  ru: {
    subject: "Код входа в CapacityLab",
    text: (code: string) =>
      `Код входа в CapacityLab: ${code}\n\nОн действует ${CODE_MINUTES} минут. Мы никогда не просим этот код. Если вы не входили, ничего делать не нужно.\n`,
  },
  en: {
    subject: "Your CapacityLab sign-in code",
    text: (code: string) =>
      `Your CapacityLab sign-in code: ${code}\n\nIt works for ${CODE_MINUTES} minutes. We never ask for this code. If you did not try to sign in, ignore this email.\n`,
  },
} as const

/** Отправлено ли письмо. В лог — только код ошибки: её текст может содержать адрес. */
export async function sendCode(env: Env, lang: Lang, email: SignInEmail, code: string): Promise<boolean> {
  try {
    const { subject, text } = LETTER[lang]
    await env.EMAIL.send({ from: FROM, to: email, subject, text: text(code) })
    return true
  } catch (error) {
    const reason = (error as { code?: unknown } | null)?.code
    console.error(
      JSON.stringify({
        event: "sign_in_letter_failed",
        code: typeof reason === "string" && /^[A-Z_]{1,60}$/.test(reason) ? reason : undefined,
      }),
    )
    return false
  }
}
