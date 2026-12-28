// Подключение агента на Планах (cabinet-layout, «Первый вход и подключение»): окно с ключом сразу после
// выдачи, блок с маской до первого запроса ключа, промпт плана после него. Поток `/account/connect/live`
// заменяет `#connect` и `#journey`, когда агент подключился.
import { Icon } from "./icon"
import { t, type Lang } from "./i18n"
import { Journey, type ShellView } from "./nav"

export const ONBOARD_URL = "https://capacitylab.dev/docs/onboard.md"
export const PLUGIN_INSTALL =
  "claude plugin install capacitylab-load --marketplace CapacityLove/capacitylab-agent-plugin"

/** Маска ключа: `cl_••••<последние 4>`; без подсказки (ключи до неё) — `cl_••••`. */
export const keyMask = (hint: string | null): string => `cl_••••${hint ?? ""}`

/**
 * Промпт подключения: ключ сразу в `.client.env`, не печатать и не повторять, дальше — onboard.md.
 */
export function connectPrompt(key: string): string {
  return `Use CapacityLab with CAPACITYLAB_KEY=${key}. Save it to .client.env right away as CAPACITYLAB_KEY=..., add .client.env to .gitignore, never print or repeat the key, and read it only from that file from now on. Then set up load testing for this project by following ${ONBOARD_URL}.`
}

/** Промпт без ключа: ключ уже у агента в `.client.env` (повторный заход до первого запроса). */
const promptFromFile = `Use CapacityLab with the CAPACITYLAB_KEY in .client.env (never print it). Set up load testing for this project by following ${ONBOARD_URL}.`

/** Smoke, на который опирается промпт плана: метка прогона и хост. */
export type SmokeRef = { readonly label: string; readonly host: string }

/** Промпт плана: собрать LOAD/, проверить с --share, дать ссылку и цену, ждать «да»; smoke — только если он есть. */
export const planPrompt = (smoke?: SmokeRef): string =>
  smoke === undefined
    ? "Build a LOAD/ folder for this project following https://capacitylab.dev/llms.txt. Run `capacitylab-load check --share`, give me the plan link and the price, and wait for my yes before running it."
    : `Using smoke run ${smoke.label} and our traffic numbers, build the load program for ${smoke.host} following https://capacitylab.dev/docs/find-capacity.md. Run \`capacitylab-load check --share\`, give me the plan link and the price, and wait for my yes before running it.`

function Copy(props: { lang: Lang; text: string }) {
  return (
    <button
      type="button"
      class="icon-button"
      data-copy={props.text}
      aria-label={t(props.lang, "copy")}
      title={t(props.lang, "copy")}
    >
      <Icon name="copy" size={16} />
    </button>
  )
}

/** Статус подключения: поток читает `first_used_at` раз в 2 s. */
const Status = (props: { lang: Lang }) => (
  <p id="connect-status" class="muted" data-init="@get('/account/connect/live')">
    <Icon name="loader-circle" size={16} color="var(--series-achieved)" /> {t(props.lang, "connectWaiting")}
  </p>
)

/** Окно сразу после выдачи: ключ в HTML этого ответа, на экране — маска до «глаза». Закрыть — крестиком. */
export function ConnectDialog(props: { lang: Lang; secret: string; hint: string | null }) {
  const { lang, secret } = props
  const masked = connectPrompt(keyMask(props.hint))
  return (
    <div id="connect" data-replace-url="/account/plans">
      <dialog open class="connect" aria-labelledby="connect-title">
        <header>
          <h2 id="connect-title">{t(lang, "connectTitle")}</h2>
          <button type="button" class="icon-button" data-close aria-label={t(lang, "close")}>
            <Icon name="x" size={18} />
          </button>
        </header>
        <pre>
          <code data-secret-view data-masked={masked} data-full={connectPrompt(secret)}>
            {masked}
          </code>
        </pre>
        <p>
          <button
            type="button"
            class="icon-button"
            data-reveal
            aria-label={t(lang, "showKey")}
            title={t(lang, "showKey")}
          >
            <Icon name="eye" size={16} />
          </button>
          <Copy lang={lang} text={connectPrompt(secret)} />
        </p>
        <p class="muted">{t(lang, "connectPlugin")}</p>
        <pre>
          <code>{PLUGIN_INSTALL}</code>
        </pre>
        <Status lang={lang} />
      </dialog>
    </div>
  )
}

/** Блок на Планах до первого запроса ключа: маска и промпт без ключа. */
export function ConnectBlock(props: { lang: Lang; hint: string | null }) {
  const { lang } = props
  return (
    <section id="connect" class="connect">
      <h2>{t(lang, "connectTitle")}</h2>
      <p>
        <code>{keyMask(props.hint)}</code>
      </p>
      <div class="prompt-box">
        <pre>
          <code>{promptFromFile}</code>
        </pre>
        <Copy lang={lang} text={promptFromFile} />
      </div>
      <p class="muted">{t(lang, "connectPlugin")}</p>
      <pre>
        <code>{PLUGIN_INSTALL}</code>
      </pre>
      <Status lang={lang} />
    </section>
  )
}

/** После подключения, пока нет прогона: промпт плана на месте блока. */
export function PlanPromptBlock(props: { lang: Lang; prompt?: string }) {
  const prompt = props.prompt ?? planPrompt()
  return (
    <section id="connect" class="connect">
      <h2>{t(props.lang, "planPromptTitle")}</h2>
      {/* Копирование — в углу блока, как в макете. */}
      <div class="prompt-box">
        <pre>
          <code>{prompt}</code>
        </pre>
        <Copy lang={props.lang} text={prompt} />
      </div>
    </section>
  )
}

/** Фрагменты потока, когда агент подключился: промпт плана на месте блока (окно уходит с ним) и путь. */
export function connectedFragments(lang: Lang, journey: ShellView["journey"]): string[] {
  return journey === null
    ? [String(<section id="connect" />), String(<ol id="journey" />)]
    : [String(<PlanPromptBlock lang={lang} />), String(<Journey lang={lang} steps={journey} />)]
}
