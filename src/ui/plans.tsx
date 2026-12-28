// Планы без плана: подключение агента и промпт плана; страница отказа кабинета.
import { t, type Lang } from "./i18n"
import { Layout, page } from "./layout"
import type { ShellView } from "./nav"
import { DeleteAccount } from "./settings"
import { ConnectBlock, ConnectDialog, PlanPromptBlock } from "./connect"

/** Что показать на Планах без плана: окно с новым ключом, блок до первого запроса, промпт плана или ничего. */
export type ConnectState =
  | { readonly kind: "dialog"; readonly secret: string; readonly hint: string | null }
  | { readonly kind: "waiting"; readonly hint: string | null }
  | { readonly kind: "plan" }
  | { readonly kind: "none" }

/**
 * Планы без плана (cabinet-layout, «Первый вход»): окно с ключом или блок подключения, после него — промпт
 * плана; у ключа с приватными отчётами вместо промпта — объяснение. План есть — страница плана (plan-view).
 */
export function plansPage(
  lang: Lang,
  key: { private: boolean; prompt: string },
  shell: ShellView,
  connect: ConnectState,
): string {
  return page(
    <Layout lang={lang} title={t(lang, "navPlans")} shell={shell}>
      <h1>{t(lang, "navPlans")}</h1>
      {connect.kind === "dialog" ? <ConnectDialog lang={lang} secret={connect.secret} hint={connect.hint} /> : null}
      {connect.kind === "waiting" ? <ConnectBlock lang={lang} hint={connect.hint} /> : null}
      {connect.kind !== "plan" ? null : key.private ? (
        <p class="muted">{t(lang, "privatePlans")}</p>
      ) : (
        <PlanPromptBlock lang={lang} prompt={key.prompt} />
      )}
    </Layout>,
  )
}

/** Отказ кабинета страницей: ключ не привязан или отозван, прогона нет, неверный адрес; `link` — куда идти. */
/** Счёт отозван: из кабинета остаются только выход и удаление аккаунта. */
export function revokedPage(lang: Lang, error?: string): string {
  return page(
    <Layout lang={lang} title="CapacityLab">
      <p>{t(lang, "accountRevoked")}</p>
      {error === undefined ? null : (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <form method="post" action="/account/sign-out">
        <button type="submit">{t(lang, "signOut")}</button>
      </form>
      <DeleteAccount lang={lang} />
    </Layout>,
  )
}

export function refusalPage(lang: Lang, message: string, link?: string): string {
  return page(
    <Layout lang={lang} title="CapacityLab">
      <p>{message}</p>
      {link === undefined ? null : (
        <p>
          <a href={link}>{link}</a>
        </p>
      )}
    </Layout>,
  )
}
