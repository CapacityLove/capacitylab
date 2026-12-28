// Настройки окном (cabinet-layout, «Настройки»): Аккаунт, Оплата, Отображение, Подключение.
import { keyMask } from "./connect"
import { Icon } from "./icon"
import type { IconName } from "./icons"
import { t, type Lang, type Word } from "./i18n"
import { Layout, page } from "./layout"
import { initialsOf, type ShellView } from "./nav"
import { RATE_UNITS, type RateUnit } from "../../shared/views/units"
import { formatDay } from "../../shared/views/time"
import type { Child } from "hono/jsx"
import { SCOPES } from "../../shared/scopes"

export type SettingsTab = "account" | "billing" | "display" | "connect"
export const SETTINGS_TABS: ReadonlyArray<SettingsTab> = ["account", "billing", "display", "connect"]

export type Display = {
  readonly lang: Lang
  readonly theme: "light" | "dark" | "auto"
  readonly tz: string
  readonly units: RateUnit
}

export type SettingsKey = {
  readonly id: string
  readonly label: string
  readonly hint: string | null
  readonly main: boolean
  readonly scopes: ReadonlyArray<string>
  readonly expires_at: string | null
  readonly revoked_at: string | null
  readonly last_used_at: string | null
  readonly limits: {
    readonly max_run_credits: number | null
    readonly max_day_credits: number | null
    readonly max_month_credits: number | null
    readonly max_rps: number | null
    readonly allowed_hosts: ReadonlyArray<string> | null
  } | null
}

/** Сроки в форме выпуска, дней; пусто — без срока. */
const TTL_DAYS = [30, 90, 365]

export type SettingsView = {
  readonly tab: SettingsTab
  /** Почта, с которой человек вошёл. */
  readonly email: string
  readonly balance: string
  /** Начисления ключа (инвайт, выдача, компенсации), новые сверху; списания за прогоны — в самих прогонах. */
  readonly credits: ReadonlyArray<{
    readonly at: number
    readonly source: "invite" | "grant" | "compensation" | "purchase" | "moneyBack"
    readonly note: string | null
    readonly amount: string
  }>
  /** Покупка кредитов включена. */
  readonly topUp: boolean
  readonly display: Display
  /** Ключи доступа счёта (presentKey), без секретов. */
  readonly keys: ReadonlyArray<SettingsKey>
  readonly now: number
  /** Новый секрет сразу после выпуска или перевыпуска: показывается один раз. */
  readonly secret?: string
  /** Ошибка формы (неверная почта при удалении, активный прогон). */
  readonly error?: string
}

const TAB: Record<SettingsTab, { word: Word; icon: IconName }> = {
  account: { word: "tabAccount", icon: "user" },
  billing: { word: "tabBilling", icon: "credit-card" },
  display: { word: "tabDisplay", icon: "monitor" },
  connect: { word: "tabConnect", icon: "key-round" },
}

/** Частые пояса и текущий: полный список IANA браузеру не нужен. */
const ZONES = [
  "UTC",
  "Europe/Moscow",
  "Europe/Berlin",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
]

const THEMES: ReadonlyArray<{ value: Display["theme"]; icon: IconName; word: Word }> = [
  { value: "light", icon: "sun", word: "themeLight" },
  { value: "dark", icon: "moon", word: "themeDark" },
  { value: "auto", icon: "sun-moon", word: "themeAuto" },
]

/** Удаление аккаунта: подтверждается почтой входа. */
export function DeleteAccount(props: { lang: Lang; email?: string }) {
  const { lang } = props
  return (
    <details class="danger">
      <summary class="outline-button danger-outline">
        <Icon name="trash" size={16} /> {t(lang, "deleteAccount")}
      </summary>
      <form method="post" action="/account/delete">
        <p class="muted">{t(lang, "deleteHint")}</p>
        <input
          name="email"
          type="email"
          required
          autocomplete="off"
          aria-label={t(lang, "email")}
          placeholder={props.email ?? ""}
        />
        <button type="submit" class="danger-button">
          {t(lang, "deleteAccount")}
        </button>
      </form>
    </details>
  )
}

function AccountTab(props: { lang: Lang; view: SettingsView }) {
  const { lang, view } = props
  return (
    <>
      <p class="account-card">
        <span class="avatar" aria-hidden="true">
          {initialsOf(view.email)}
        </span>
        <strong>{view.email}</strong>
      </p>
      <DeleteAccount lang={lang} email={view.email} />
    </>
  )
}

const SOURCE: Record<SettingsView["credits"][number]["source"], Word> = {
  invite: "creditInvite",
  grant: "creditGrant",
  compensation: "creditCompensation",
  purchase: "creditPurchase",
  moneyBack: "creditMoneyBack",
}

function BillingTab(props: { lang: Lang; view: SettingsView }) {
  const { lang, view } = props
  return (
    <>
      <p class="balance-row">
        <span class="muted">{t(lang, "balanceWord")}</span>
        <strong class="balance">{view.balance}</strong>
      </p>
      {view.topUp ? (
        <form method="post" action="/account/settings/topup">
          <button type="submit">{t(lang, "topUp")}</button>
        </form>
      ) : null}
      {view.credits.length === 0 ? null : (
        <>
          <h3>{t(lang, "creditHistory")}</h3>
          <div class="table-scroll">
            <table class="credits">
              <thead>
                <tr>
                  <th>{t(lang, "creditDate")}</th>
                  <th>{t(lang, "creditSource")}</th>
                  <th>{t(lang, "creditAmount")}</th>
                </tr>
              </thead>
              <tbody>
                {view.credits.map((c) => (
                  <tr>
                    <td>{formatDay(c.at, view.display.tz, lang, view.now)}</td>
                    <td>
                      {t(lang, SOURCE[c.source])}
                      {c.note === null ? "" : ` · ${c.note}`}
                    </td>
                    <td>{c.amount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  )
}

/** «Europe/Moscow (UTC+3)»: смещение пояса сейчас; UTC — без скобок. */
export const zoneLabel = (zone: string, now: number): string => {
  if (zone === "UTC") return zone
  const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "shortOffset" })
    .formatToParts(new Date(now))
    .find((p) => p.type === "timeZoneName")?.value
  return offset === undefined ? zone : `${zone} (${offset.replace("GMT", "UTC")})`
}

/** Строка настройки: подпись слева, переключатель справа. */
function Segmented(props: {
  legend: string
  name: string
  items: ReadonlyArray<{ value: string; checked: boolean; label: Child; title?: string }>
}) {
  return (
    <fieldset class="setting-row">
      <legend>{props.legend}</legend>
      <span class="segmented">
        {props.items.map((item) => (
          <label title={item.title}>
            <input type="radio" name={props.name} value={item.value} checked={item.checked} />
            <span>{item.label}</span>
          </label>
        ))}
      </span>
    </fieldset>
  )
}

/** Отображение: применяется сразу при смене (cabinet.js, data-autosubmit), без JS — кнопкой. */
function DisplayTab(props: { lang: Lang; view: SettingsView }) {
  const { lang, view } = props
  const d = view.display
  const zones = ZONES.includes(d.tz) ? ZONES : [d.tz, ...ZONES]
  return (
    <form method="post" action="/account/settings/display" class="display" data-autosubmit>
      <Segmented
        legend={t(lang, "language")}
        name="lang"
        items={[
          { value: "ru", checked: d.lang === "ru", label: "Русский" },
          { value: "en", checked: d.lang === "en", label: "English" },
        ]}
      />
      <Segmented
        legend={t(lang, "theme")}
        name="theme"
        items={THEMES.map((theme) => ({
          value: theme.value,
          checked: d.theme === theme.value,
          title: t(lang, theme.word),
          label: <Icon name={theme.icon} size={16} label={t(lang, theme.word)} />,
        }))}
      />
      <label class="setting-row">
        <span>{t(lang, "timezone")}</span>
        <select name="tz" data-tz-select>
          {zones.map((zone) => (
            <option value={zone} selected={d.tz === zone}>
              {zoneLabel(zone, view.now)}
            </option>
          ))}
        </select>
      </label>
      <Segmented
        legend={t(lang, "units")}
        name="units"
        items={RATE_UNITS.map((unit) => ({ value: unit, checked: d.units === unit, label: unit.toUpperCase() }))}
      />
      <noscript>
        <button type="submit">{t(lang, "save")}</button>
      </noscript>
    </form>
  )
}

function keyState(lang: Lang, key: SettingsKey, now: number): string {
  if (key.expires_at !== null && Date.parse(key.expires_at) <= now) return t(lang, "keyExpired")
  return key.expires_at === null ? t(lang, "noExpiry") : `${t(lang, "keyUntil")} ${key.expires_at.slice(0, 10)}`
}

function keyUsed(lang: Lang, key: SettingsKey, now: number): string {
  if (key.last_used_at === null) return t(lang, "neverUsed")
  const day = key.last_used_at.slice(0, 10)
  return day === new Date(now).toISOString().slice(0, 10) ? t(lang, "usedToday") : `${t(lang, "lastUsed")} ${day}`
}

/** Права человеческими словами: подпись и короткая пояснялка в форме выпуска. */
const SCOPE_WORD: Record<(typeof SCOPES)[number], { word: Word; hint: Word }> = {
  "runs:read": { word: "scopeRunsRead", hint: "scopeRunsReadHint" },
  "runs:write": { word: "scopeRunsWrite", hint: "scopeRunsWriteHint" },
  "settings:write": { word: "scopeSettings", hint: "scopeSettingsHint" },
  "keys:manage": { word: "scopeKeys", hint: "scopeKeysHint" },
}

const scopeWord = (lang: Lang, scope: string): string =>
  scope in SCOPE_WORD ? t(lang, SCOPE_WORD[scope as (typeof SCOPES)[number]].word) : scope

/** Поля пределов ключа: одни и те же у нового ключа и у выпущенного. */
function LimitFields(props: { lang: Lang; limits: SettingsKey["limits"] }) {
  const { lang, limits } = props
  const numbers = [
    ["max_run_credits", "limitRun"],
    ["max_day_credits", "limitDay"],
    ["max_month_credits", "limitMonth"],
    ["max_rps", "limitRps"],
  ] as const
  return (
    <fieldset class="field">
      <legend>{t(lang, "keyLimits")}</legend>
      <p class="muted">{t(lang, "keyLimitsHint")}</p>
      {numbers.map(([name, word]) => (
        <label class="field">
          <span>{t(lang, word)}</span>
          <input name={name} type="number" min={1} step={1} value={limits?.[name] ?? ""} />
        </label>
      ))}
      <label class="field">
        <span>{t(lang, "limitHosts")}</span>
        <input
          name="allowed_hosts"
          type="text"
          placeholder="stage.example.com, *.dev.example.com"
          value={limits?.allowed_hosts?.join(", ") ?? ""}
        />
      </label>
    </fieldset>
  )
}

/** Заданные пределы одной строкой: `Кредитов за день: 10`. */
const limitWords = (lang: Lang, limits: NonNullable<SettingsKey["limits"]>): string[] => [
  ...(limits.max_run_credits === null ? [] : [`${t(lang, "limitRun")}: ${limits.max_run_credits}`]),
  ...(limits.max_day_credits === null ? [] : [`${t(lang, "limitDay")}: ${limits.max_day_credits}`]),
  ...(limits.max_month_credits === null ? [] : [`${t(lang, "limitMonth")}: ${limits.max_month_credits}`]),
  ...(limits.max_rps === null ? [] : [`${t(lang, "limitRps")}: ${limits.max_rps}`]),
  ...(limits.allowed_hosts === null ? [] : [`${t(lang, "limitHosts")}: ${limits.allowed_hosts.join(", ")}`]),
]

function ConnectTab(props: { lang: Lang; view: SettingsView }) {
  const { lang, view } = props
  return (
    <div id="keys">
      {view.error === undefined ? null : <p class="error">{view.error}</p>}
      {view.secret === undefined ? null : (
        <div class="secret" role="status">
          <p>
            <strong>{t(lang, "newKeyOnce")}</strong>
          </p>
          <div class="secret-value">
            <pre>
              <code>{`CAPACITYLAB_KEY=${view.secret}`}</code>
            </pre>
            <button type="button" data-copy={`CAPACITYLAB_KEY=${view.secret}`}>
              <Icon name="copy" size={16} /> {t(lang, "copy")}
            </button>
          </div>
        </div>
      )}
      <details class="new-key" data-reset>
        <summary class="keys-head">
          <h3>{t(lang, "accessKeys")}</h3>
          <span class="button">
            <Icon name="plus" size={16} /> {t(lang, "newKey")}
          </span>
        </summary>
        <form method="post" action="/account/keys" class="issue-key" data-inplace="keys">
          <h4>{t(lang, "newKey")}</h4>
          <label class="field">
            <span>{t(lang, "keyPurpose")}</span>
            <input name="label" type="text" required maxlength={64} placeholder={t(lang, "keyLabel")} />
          </label>
          <fieldset class="field">
            <legend>{t(lang, "keyScopes")}</legend>
            {SCOPES.map((scope) => (
              <label class="choice">
                <input type="checkbox" name="scope" value={scope} checked={scope === "runs:write"} />
                <span>
                  {t(lang, SCOPE_WORD[scope].word)}
                  <small class="muted">{t(lang, SCOPE_WORD[scope].hint)}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset class="field">
            <legend>{t(lang, "keyExpiry")}</legend>
            <span class="segmented">
              {TTL_DAYS.map((days) => (
                <label>
                  <input type="radio" name="ttl_days" value={String(days)} checked={days === 30} />{" "}
                  {days === 365 ? t(lang, "oneYear") : `${days} ${t(lang, "daysShort")}`}
                </label>
              ))}
              <label>
                <input type="radio" name="ttl_days" value="" /> {t(lang, "noExpiry")}
              </label>
            </span>
          </fieldset>
          <LimitFields lang={lang} limits={null} />
          <div class="form-actions">
            <button type="submit">{t(lang, "createKey")}</button>
            <button type="button" class="ghost" data-close-details>
              {t(lang, "cancel")}
            </button>
          </div>
        </form>
      </details>
      <ul class="key-list">
        {view.keys
          .filter((key) => key.revoked_at === null)
          .map((key) => {
            const live = key.expires_at === null || Date.parse(key.expires_at) > view.now
            return (
              <li class="key-row" data-key={key.id}>
                <div class="key-info">
                  <p class="key-name">
                    {key.label}
                    {key.main ? <span class="chip">{t(lang, "mainKey")}</span> : null}
                  </p>
                  <p class="key-meta muted">
                    <code>{keyMask(key.hint)}</code>
                    {key.scopes.map((scope) => (
                      <span class="chip">{scopeWord(lang, scope)}</span>
                    ))}
                    <span>{keyState(lang, key, view.now)}</span>
                    <span>{keyUsed(lang, key, view.now)}</span>
                    {key.limits === null ? null : limitWords(lang, key.limits).map((word) => <span>{word}</span>)}
                  </p>
                  {live ? (
                    <details class="key-limits">
                      <summary>{t(lang, "keyLimits")}</summary>
                      <form method="post" action={`/account/keys/${key.id}/limits`} data-inplace="keys">
                        <LimitFields lang={lang} limits={key.limits} />
                        <button type="submit">{t(lang, "saveLimits")}</button>
                      </form>
                    </details>
                  ) : null}
                </div>
                {live ? (
                  <span class="key-actions">
                    <form
                      method="post"
                      action={`/account/keys/${key.id}/rotate`}
                      data-confirm={t(lang, "rotateConfirm")}
                      data-inplace="keys"
                    >
                      <button
                        type="submit"
                        class="icon-button"
                        aria-label={t(lang, "rotateKey")}
                        title={t(lang, "rotateKey")}
                      >
                        <Icon name="refresh-cw" size={16} />
                      </button>
                    </form>
                    <form
                      method="post"
                      action={`/account/keys/${key.id}/revoke`}
                      data-confirm={t(lang, "revokeConfirm")}
                      data-inplace="keys"
                    >
                      <button
                        type="submit"
                        class="icon-button"
                        aria-label={t(lang, "revokeKey")}
                        title={t(lang, "revokeKey")}
                      >
                        <Icon name="trash" size={16} />
                      </button>
                    </form>
                  </span>
                ) : null}
              </li>
            )
          })}
      </ul>
    </div>
  )
}

/** Страница настроек: окно поверх кабинета; крестик возвращает на Планы. */
export function settingsPage(lang: Lang, view: SettingsView, shell: ShellView): string {
  return page(
    <Layout lang={lang} title={t(lang, "settings")} shell={shell}>
      <a class="backdrop" href="/account/plans" aria-label={t(lang, "close")} tabindex={-1} />
      <dialog open class="settings" aria-label={t(lang, "settings")}>
        <nav class="tabs" aria-label={t(lang, "settings")}>
          <p class="tabs-caption">{t(lang, "settings")}</p>
          {SETTINGS_TABS.map((tab) => (
            <a href={`/account/settings?tab=${tab}`} aria-current={view.tab === tab ? "page" : undefined}>
              <Icon name={TAB[tab].icon} size={16} />
              {t(lang, TAB[tab].word)}
            </a>
          ))}
        </nav>
        <section class="tab-body">
          <header>
            <h2>{t(lang, TAB[view.tab].word)}</h2>
            <a class="icon-button" href="/account/plans" aria-label={t(lang, "close")}>
              <Icon name="x" size={18} />
            </a>
          </header>
          {view.error === undefined ? null : <p class="error">{view.error}</p>}
          {view.tab === "account" ? <AccountTab lang={lang} view={view} /> : null}
          {view.tab === "billing" ? <BillingTab lang={lang} view={view} /> : null}
          {view.tab === "display" ? <DisplayTab lang={lang} view={view} /> : null}
          {view.tab === "connect" ? <ConnectTab lang={lang} view={view} /> : null}
        </section>
      </dialog>
    </Layout>,
  )
}

/** Страница после удаления аккаунта: сессий у человека уже нет. */
export function deletedPage(lang: Lang): string {
  return page(
    <Layout lang={lang} title="CapacityLab">
      <p>{t(lang, "accountDeleted")}</p>
    </Layout>,
  )
}
