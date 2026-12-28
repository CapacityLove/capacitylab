// Страница входа: Google, GitHub или код на почту. Работает без JavaScript.
import type { SignInEmail } from "../sign-in/email"
import { t, type Lang, type Word } from "./i18n"
import { Layout, page } from "./layout"

export type SignInProblem = "email" | "code" | "tooMany" | "social" | "socialEmail" | "unavailable"

export type SignInView =
  | { readonly step: "email"; readonly problem?: SignInProblem | undefined }
  | { readonly step: "code"; readonly email: SignInEmail; readonly problem?: SignInProblem | undefined }

const PROBLEM: Record<SignInProblem, Word> = {
  email: "signInBadEmail",
  code: "signInBadCode",
  tooMany: "signInTooMany",
  social: "signInSocialFailed",
  socialEmail: "signInSocialEmail",
  unavailable: "signInUnavailable",
}

export function signInPage(lang: Lang, view: SignInView): string {
  return page(
    <Layout lang={lang} title={t(lang, "signIn")} mode="shared-static">
      <div class="sign-in">
        <h1>{t(lang, "signInTitle")}</h1>
        {view.problem === undefined ? null : (
          <p class="error" role="alert">
            {t(lang, PROBLEM[view.problem])}
          </p>
        )}
        {view.step === "email" ? (
          <>
            <form method="post" action="/sign-in/google">
              <button type="submit" class="outline-button">
                {t(lang, "signInGoogle")}
              </button>
            </form>
            <form method="post" action="/sign-in/github">
              <button type="submit" class="outline-button">
                {t(lang, "signInGitHub")}
              </button>
            </form>
            <form method="post" action="/sign-in/code">
              <label for="email">{t(lang, "email")}</label>
              <input id="email" name="email" type="email" required maxlength={254} autocomplete="email" />
              <button type="submit">{t(lang, "signInSendCode")}</button>
            </form>
          </>
        ) : (
          <>
            <p>
              {t(lang, "signInCodeSent")} {view.email}
            </p>
            <form method="post" action="/sign-in/verify">
              <input type="hidden" name="email" value={view.email} />
              <label for="code">{t(lang, "signInCode")}</label>
              <input
                id="code"
                name="code"
                required
                autofocus
                inputmode="numeric"
                autocomplete="one-time-code"
                pattern="[0-9 ]{8,9}"
                maxlength={9}
              />
              <button type="submit">{t(lang, "signIn")}</button>
            </form>
            <form method="post" action="/sign-in/code">
              <input type="hidden" name="email" value={view.email} />
              <button type="submit" class="outline-button">
                {t(lang, "signInNewCode")}
              </button>
            </form>
            <p>
              <a href="/sign-in">{t(lang, "signInOtherWay")}</a>
            </p>
          </>
        )}
      </div>
    </Layout>,
  )
}
