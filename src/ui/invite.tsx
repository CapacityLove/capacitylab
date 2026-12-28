// Страница инвайта (/i/:token) на дизайн-системе кабинета: адреса, подтверждение хостов, smoke и «Прод?»
//. Без скриптов: формы на свой адрес, окно — HTML popover.
import { MAX_WINDOWS } from "../../shared/requests"
import type { InviteCard } from "../../shared/credits"
import { PLATFORMS, UNKNOWN_RULE, noticeLetter, platformOf, type Platform } from "../hosting"
import type { HostView, HostWindowsView, InvitePage, SmokeView } from "../invite"
import { DNS_PREFIX, PROOF_PATH, proofLine, type ProofResult } from "../proof"
import type { DomainListProblem } from "../guest"
import type { Lang } from "./i18n"
import { Icon } from "./icon"
import { Layout, page } from "./layout"

const WORDS = {
  ru: {
    title: "Проверка сайта",
    limits: (i: InviteCard) => `${i.credits} кредитов · до ${i.maxRps} итераций/с · до ${i.maxDurationS} с на прогон`,
    urls: "Домены",
    add: "Добавить домен",
    next: "Продолжить",
    refresh: "Обновить",
    line: "Строка подтверждения",
    where: (file: string, dns: string) => `Файл ${file} или TXT ${dns}`,
    host: "Хост",
    state: "Статус",
    proven: (method: "file" | "dns") => (method === "file" ? "Подтверждён файлом" : "Подтверждён DNS"),
    notProven: "Не подтверждён",
    unchecked: "Не проверен",
    answered: (file: string, dns: string) => `Файл: ${file}. DNS: ${dns}.`,
    smoke: "Smoke",
    prod: "Прод",
    running: (host: string) => `Smoke ${host} идёт`,
    passed: (host: string, codes: string, ms: number) => `Smoke ${host}: ${codes} за ${ms} мс`,
    notStarted: (host: string) => `Smoke ${host} не запустился: `,
    signIn: "Войти",
    haveAccount: "Уже есть счёт",
    claim: "Войти и получить ключ",
    forOne: "Приглашение для одного человека: войдите с почтой, на которую оно пришло.",
    windows: "Окна тестирования",
    windowsHint: "mon-fri, sat,sun или daily · ЧЧ:ММ",
    tz: "Часовой пояс",
    days: "Дни",
    from: "С",
    to: "До",
    save: "Сохранить",
    close: "Закрыть",
    hosting: "Хостинг",
    unknownHosting: "Хостинг не определён",
    rules: "Правила хостингов",
    source: "Источник",
    letter: "Письмо хостингу",
    noLetter: "Уведомление не требуется",
    problem: {
      missing: "Введите домен",
      invalid: "Нужен домен вида shop.example.com",
      credentials: "Уберите логин и пароль",
      too_many: "Не больше 10 хостов",
    } satisfies Record<DomainListProblem["problem"], string>,
    atLine: (line: number) => `, строка ${line}`,
  },
  en: {
    title: "Check your site",
    limits: (i: InviteCard) =>
      `${i.credits} credits · up to ${i.maxRps} iterations/s · up to ${i.maxDurationS} s per run`,
    urls: "Domains",
    add: "Add a domain",
    next: "Continue",
    refresh: "Refresh",
    line: "Proof line",
    where: (file: string, dns: string) => `File ${file} or TXT ${dns}`,
    host: "Host",
    state: "Status",
    proven: (method: "file" | "dns") => (method === "file" ? "Proven by file" : "Proven by DNS"),
    notProven: "Not proven",
    unchecked: "Not checked",
    answered: (file: string, dns: string) => `File: ${file}. DNS: ${dns}.`,
    smoke: "Smoke",
    prod: "Production",
    running: (host: string) => `Smoke of ${host} is running`,
    passed: (host: string, codes: string, ms: number) => `Smoke of ${host}: ${codes} in ${ms} ms`,
    notStarted: (host: string) => `Smoke of ${host} did not start: `,
    signIn: "Sign in",
    haveAccount: "Already have an account",
    claim: "Sign in and get a key",
    forOne: "This invite is for one person: sign in with the email it was sent to.",
    windows: "Test windows",
    windowsHint: "mon-fri, sat,sun or daily · HH:MM",
    tz: "Time zone",
    days: "Days",
    from: "From",
    to: "To",
    save: "Save",
    close: "Close",
    hosting: "Hosting",
    unknownHosting: "Hosting not recognised",
    rules: "Hosting rules",
    source: "Source",
    letter: "Notice to the hosting",
    noLetter: "No notice needed",
    problem: {
      missing: "Enter a domain",
      invalid: "A domain looks like shop.example.com",
      credentials: "Remove the login and password",
      too_many: "At most 10 hosts",
    } satisfies Record<DomainListProblem["problem"], string>,
    atLine: (line: number) => `, line ${line}`,
  },
} as const

type Words = (typeof WORDS)[Lang]

const WINDOW_ROWS = 3

/** Домены страницы скрытыми полями: формы строки хоста и окна «Прод» возвращают ту же страницу. */
function DomainList(props: { view: InvitePage }) {
  return (
    <>
      {props.view.domains
        .filter((domain) => domain !== "")
        .map((domain) => (
          <input type="hidden" name="d" value={domain} />
        ))}
    </>
  )
}

const windowsText = (windows: HostWindowsView) =>
  `${windows.windows.map((window) => `${window.days} ${window.from}–${window.to}`).join("; ")} · ${windows.tz}`

function SmokeState(props: { w: Words; host: string; view: SmokeView }) {
  const { w, host, view } = props
  if (view.kind === "running")
    return (
      <p class="invite-state">
        <Icon name="loader-circle" />
        {w.running(host)}
      </p>
    )
  if (view.kind === "failed")
    return (
      <p class="invite-state warn">
        <Icon name="circle-x" />
        {w.notStarted(host) + view.message}
      </p>
    )
  return (
    <p class={view.passed ? "invite-state better" : "invite-state warn"}>
      <Icon name={view.passed ? "circle-check" : "circle-x"} />
      {w.passed(host, view.codes, view.medianMs)}
    </p>
  )
}

function ProofState(props: { w: Words; proof: ProofResult | undefined }) {
  const { w, proof } = props
  if (proof === undefined)
    return (
      <span class="invite-state muted">
        <Icon name="circle" size={16} />
        {w.unchecked}
      </span>
    )
  if (proof.ok)
    return (
      <span class="invite-state better">
        <Icon name="circle-check" size={16} />
        {w.proven(proof.method)}
      </span>
    )
  return (
    <>
      <span class="invite-state warn">
        <Icon name="circle-x" size={16} />
        {w.notProven}
      </span>
      <small class="muted">{w.answered(proof.file, proof.dns)}</small>
    </>
  )
}

function PlatformRule(props: { w: Words; lang: Lang; platform: Platform }) {
  const { w, lang, platform } = props
  return (
    <>
      <p>{platform.rule[lang]}</p>
      <p class="muted">
        <small>
          {platform.channel === undefined ? null : platform.channel.startsWith("https://") ? (
            <>
              <a href={platform.channel} rel="noreferrer">
                {platform.channel}
              </a>{" "}
              ·{" "}
            </>
          ) : (
            <>{platform.channel} · </>
          )}
          <a href={platform.source} rel="noreferrer">
            {w.source}
          </a>{" "}
          · {platform.checkedAt}
        </small>
      </p>
    </>
  )
}

function ProdPanel(props: { view: InvitePage; host: HostView; index: number }) {
  const { view, host, index } = props
  const w = WORDS[view.lang]
  const name = new URL(host.origin).host
  const id = `prod-${index}`
  const rows: Array<{ days: string; from: string; to: string }> = [...(host.windows?.windows ?? [])]
  const target = Math.min(MAX_WINDOWS, Math.max(WINDOW_ROWS, rows.length + 1))
  while (rows.length < target) rows.push({ days: "", from: "", to: "" })
  const seen = host.proof?.headers
  const platform = platformOf(new URL(host.origin).hostname, seen)
  const letter = noticeLetter(
    platform,
    {
      host: name,
      windows: (host.windows?.windows ?? []).map((window) => `${window.days} ${window.from}-${window.to}`),
      tz: host.windows?.tz,
    },
    view.lang,
  )
  return (
    <div popover="auto" id={id} class="invite-panel" aria-label={`${w.prod}: ${name}`}>
      <header>
        <h2>{name}</h2>
        <button type="button" class="icon-button" popovertarget={id} popovertargetaction="hide" aria-label={w.close}>
          <Icon name="x" />
        </button>
      </header>
      <form method="post" action={`/i/${encodeURIComponent(view.token)}/windows`}>
        <DomainList view={view} />
        <input type="hidden" name="host" value={name} />
        <h3>
          <Icon name="calendar-clock" />
          {w.windows}
        </h3>
        <label>
          {w.tz}
          <input name="tz" maxlength={64} placeholder="Europe/Moscow" value={host.windows?.tz ?? ""} />
        </label>
        <div class="window-rows">
          <span class="muted">{w.days}</span>
          <span class="muted">{w.from}</span>
          <span class="muted">{w.to}</span>
          {rows.map((row, n) => (
            <>
              <input
                name="days"
                aria-label={`${w.days} ${n + 1}`}
                placeholder="mon-fri"
                maxlength={64}
                value={row.days}
              />
              <input name="from" aria-label={`${w.from} ${n + 1}`} placeholder="01:00" maxlength={5} value={row.from} />
              <input name="to" aria-label={`${w.to} ${n + 1}`} placeholder="05:00" maxlength={5} value={row.to} />
            </>
          ))}
        </div>
        <p class="muted">
          <small>{w.windowsHint}</small>
        </p>
        <button type="submit">{w.save}</button>
      </form>
      <h3>{w.hosting}</h3>
      {platform !== undefined ? (
        <>
          <p>
            <strong>{platform.name}</strong>
          </p>
          <PlatformRule w={w} lang={view.lang} platform={platform} />
        </>
      ) : seen !== undefined ? (
        <>
          <p>
            <strong>{w.unknownHosting}</strong>
          </p>
          <p>{UNKNOWN_RULE[view.lang]}</p>
        </>
      ) : (
        <details>
          <summary>{w.rules}</summary>
          {PLATFORMS.map((item) => (
            <>
              <p>
                <strong>{item.name}</strong>
              </p>
              <PlatformRule w={w} lang={view.lang} platform={item} />
            </>
          ))}
          <p>{UNKNOWN_RULE[view.lang]}</p>
        </details>
      )}
      {platform?.notice === "not_required" ? (
        <p class="muted">{w.noLetter}</p>
      ) : (
        <details>
          <summary>{w.letter}</summary>
          <textarea readonly rows={12}>
            {letter}
          </textarea>
        </details>
      )}
    </div>
  )
}

/** Строка домена: поле, статус подтверждения, Smoke (кнопка той же формы) и «Прод» — только у гостя. */
function DomainRow(props: { view: InvitePage; domain: string; n: number }) {
  const { view, domain, n } = props
  const w = WORDS[view.lang]
  const index = view.hosts.findIndex((host) => new URL(host.origin).host === domain)
  const host = index < 0 ? undefined : view.hosts[index]
  return (
    <div class="domain-row">
      <input
        name="d"
        aria-label={`${w.urls} ${n + 1}`}
        placeholder="shop.example.com"
        autocomplete="off"
        spellcheck={false}
        maxlength={253}
        value={domain}
      />
      {host === undefined || view.guestKeyId === null ? null : (
        <>
          <ProofState w={w} proof={host.proof} />
          <span class="domain-actions">
            <button
              type="submit"
              class="secondary"
              formaction={`/i/${encodeURIComponent(view.token)}/smoke`}
              name="host"
              value={domain}
            >
              {w.smoke}
            </button>
            <button type="button" class="outline-button" popovertarget={`prod-${index}`}>
              <Icon name="calendar-clock" size={16} />
              {w.prod}
            </button>
          </span>
          {host.windows === undefined ? null : (
            <small class="muted">
              <Icon name="calendar-clock" size={14} /> {windowsText(host.windows)}
            </small>
          )}
        </>
      )}
    </div>
  )
}

/** Страница инвайта: тот же Layout и ui.css, что у кабинета; скриптов нет. */
export function renderInviteHtml(view: InvitePage): string {
  const w = WORDS[view.lang]
  const guest = view.guestKeyId
  const first = view.hosts[0]
  const firstHost = first === undefined ? undefined : new URL(first.origin)
  const problem =
    view.problem === undefined
      ? undefined
      : w.problem[view.problem.problem] + (view.problem.problem === "missing" ? "" : w.atLine(view.problem.line))
  return page(
    <Layout
      lang={view.lang}
      title={w.title}
      mode="shared-static"
      head={
        // Токен инвайта — в адресе: Referer со ссылок на правила хостингов его не уносит.
        <>
          <meta name="referrer" content="same-origin" />
          {view.smoke?.view.kind === "running" ? <meta http-equiv="refresh" content="3" /> : null}
        </>
      }
    >
      <h1>{w.title}</h1>
      <p class="muted">{w.limits(view.invite)}</p>
      {view.invite.emailKey === null ? null : (
        // Инвайт с почтой: без гостевого счёта, ключ — только входом с этой почтой.
        <form method="post" action="/account/claim">
          <input type="hidden" name="invite" value={view.token} />
          <p>{w.forOne}</p>
          <button type="submit">{w.claim}</button>
        </form>
      )}
      {view.invite.emailKey !== null ? null : (
        <>
          {view.smoke === undefined ? null : <SmokeState w={w} host={view.smoke.host} view={view.smoke.view} />}
          {guest === null ? null : (
            <section>
              <h2>{w.line}</h2>
              <div class="prompt-box">
                <pre>
                  <code>{proofLine(guest)}</code>
                </pre>
              </div>
              <p class="muted">
                <small>
                  {w.where(
                    firstHost === undefined ? PROOF_PATH : `${firstHost.origin}${PROOF_PATH}`,
                    `${DNS_PREFIX}${firstHost === undefined ? "<host>" : firstHost.hostname}`,
                  )}
                </small>
              </p>
            </section>
          )}
          {/* Основная кнопка — первой в разметке: Enter в поле домена отправляет её, а не «+» и не Smoke. На экране она — под списком. */}
          <form method="post" action={`/i/${encodeURIComponent(view.token)}/check`} class="invite-form">
            <button type="submit" class="invite-submit">
              {guest === null ? (
                <>
                  {w.next}
                  <Icon name="arrow-right" size={16} />
                </>
              ) : (
                <>
                  <Icon name="refresh-cw" size={16} />
                  {w.refresh}
                </>
              )}
            </button>
            <fieldset class="domain-rows">
              <legend>{w.urls}</legend>
              {(view.domains.length === 0 ? [""] : view.domains).map((domain, n) => (
                <DomainRow view={view} domain={domain} n={n} />
              ))}
            </fieldset>
            <button
              type="submit"
              name="add"
              value="1"
              class="icon-button domain-add"
              aria-label={w.add}
              title={w.add}
              formnovalidate
            >
              <Icon name="plus" />
            </button>
            {problem === undefined ? null : <p class="warn">{problem}</p>}
            {view.refusal === undefined ? null : <p class="warn">{view.refusal}</p>}
          </form>
          {guest === null ? null : view.hosts.map((host, index) => <ProdPanel view={view} host={host} index={index} />)}
          {guest === null ? (
            <form method="post" action="/account/claim" class="invite-aside">
              <input type="hidden" name="invite" value={view.token} />
              <span class="muted">{w.haveAccount}</span>
              <button type="submit" class="secondary">
                {w.claim}
              </button>
            </form>
          ) : (
            <p class="invite-aside">
              <a class="outline-button" href="/account">
                {w.signIn}
              </a>
            </p>
          )}
        </>
      )}
    </Layout>,
  )
}
