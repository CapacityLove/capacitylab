// Страница подтверждения входа CLI: код, метка, права, срок и Allow/Deny.
import { t, type Lang } from "./i18n"
import { Layout, page } from "./layout"

export type CliLoginView = {
  readonly code: string
  readonly label: string
  readonly scopes: ReadonlyArray<string>
  readonly ttlDays: number
  readonly openedAt: string
  readonly full: boolean
}

export function cliLoginPage(lang: Lang, view: CliLoginView): string {
  return page(
    <Layout lang={lang} title={t(lang, "cliLoginTitle")}>
      <h1>{t(lang, "cliLoginTitle")}</h1>
      <p>
        <strong>{t(lang, "cliLoginWarn")}</strong>
      </p>
      <dl>
        <dt>{t(lang, "cliLoginCode")}</dt>
        <dd>
          <code>{view.code}</code>
        </dd>
        <dt>{t(lang, "cliLoginLabel")}</dt>
        <dd>{view.label}</dd>
        <dt>{t(lang, "cliLoginScopes")}</dt>
        <dd>{view.scopes.join(", ")}</dd>
        <dt>{t(lang, "cliLoginExpiry")}</dt>
        <dd>
          {view.ttlDays} {t(lang, "cliLoginDays")}
        </dd>
        <dt>{t(lang, "cliLoginOpened")}</dt>
        <dd>{view.openedAt}</dd>
      </dl>
      {view.full ? (
        <p>{t(lang, "cliLoginFull")}</p>
      ) : (
        <form method="post" action="/account/cli/approve">
          <input type="hidden" name="code" value={view.code} />
          <button type="submit">{t(lang, "cliLoginAllow")}</button>
        </form>
      )}
      <form method="post" action="/account/cli/deny">
        <input type="hidden" name="code" value={view.code} />
        <button type="submit" class="secondary">
          {t(lang, "cliLoginDeny")}
        </button>
      </form>
    </Layout>,
  )
}
