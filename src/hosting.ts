// Правила хостингов о нагрузочных тестах для окна «Прод?» страницы инвайта.
// Хостинг узнаётся по заголовкам ответа на файл подтверждения — других запросов к хосту нет.
// Каждое правило — по официальной странице платформы; `checkedAt` — когда её читали. Пересмотр — issue `ops`.
import type { SeenHeaders } from "./proof"

export type Platform = {
  readonly id: string
  readonly name: string
  /** Признак в имени хоста или в заголовках его ответа. */
  readonly match: (headers: SeenHeaders, hostname: string) => boolean
  /** Нужно ли писать хостингу до нагрузочного теста. */
  readonly notice: "required" | "above_threshold" | "not_required" | "unknown"
  readonly rule: { readonly ru: string; readonly en: string }
  /** Куда писать — если платформа это называет. */
  readonly channel?: string
  readonly source: string
  readonly checkedAt: string
}

const has = (headers: SeenHeaders, name: string) => headers[name] !== undefined
const server = (headers: SeenHeaders) => (headers.server ?? "").toLowerCase()

/** Платформы без явного правила о нагрузке: в окне — общий совет и общий черновик. */
export const UNKNOWN_RULE = {
  ru: "Явных правил о нагрузочных тестах у этого хостинга мы не нашли. До теста на проде спросите поддержку: часто достаточно письма с датой, окном и ожидаемой нагрузкой.",
  en: "We found no explicit load-testing rule for this hosting. Before testing production, ask their support: usually an email with the date, window and expected load is enough.",
} as const

export const PLATFORMS: ReadonlyArray<Platform> = [
  {
    // По имени и раньше Cloudflare: перед fly.dev стоит его прокси.
    id: "fly",
    name: "Fly.io",
    match: (_, hostname) => hostname.endsWith(".fly.dev"),
    notice: "unknown",
    rule: UNKNOWN_RULE,
    source: "https://fly.io/legal/acceptable-use-policy/",
    checkedAt: "2026-12-22",
  },
  {
    id: "vercel",
    name: "Vercel",
    match: (h) => has(h, "x-vercel-id") || server(h) === "vercel",
    notice: "required",
    rule: {
      ru: "Нагрузочные тесты — только на тарифе Enterprise и с разрешением заранее; трафик с несогласованных IP блокируют. Адреса наших генераторов меняются от прогона к прогону: постоянные — только у ключа со static egress.",
      en: "Load tests only on the Enterprise plan with prior authorization; traffic from unagreed IPs is blocked. Our generator addresses change between runs; fixed ones need a key with static egress.",
    },
    channel: "Vercel support or your account representative",
    source: "https://vercel.com/kb/guide/what-s-vercel-s-policy-regarding-load-testing-deployments",
    checkedAt: "2026-12-21",
  },
  {
    id: "netlify",
    name: "Netlify",
    match: (h) => has(h, "x-nf-request-id") || server(h) === "netlify",
    notice: "required",
    rule: {
      ru: "Нагрузочные тесты — только по контракту с расширенной поддержкой и с уведомлением за неделю.",
      en: "Load tests only under a contract with extended support, with one week's advance notice.",
    },
    channel: "https://www.netlify.com/support/",
    source: "https://www.netlify.com/support-scope/",
    checkedAt: "2026-12-21",
  },
  {
    id: "heroku",
    name: "Heroku",
    match: (h) => (h.via ?? "").toLowerCase().includes("vegur") || server(h) === "heroku",
    notice: "above_threshold",
    rule: {
      ru: "Common Runtime: до 10 000 запросов/с одобрение не нужно; выше — одобрение не позже чем за 2 рабочих дня. Private Spaces: при старте больше 150 запросов/с попросите прогреть балансировщик.",
      en: "Common Runtime: no approval up to 10,000 requests/s; above that, approval at least two business days ahead. Private Spaces: ask to pre-warm the load balancer if the test starts above 150 requests/s.",
    },
    channel: "Heroku support",
    source: "https://devcenter.heroku.com/articles/load-testing-guidelines",
    checkedAt: "2026-12-21",
  },
  {
    id: "aws",
    name: "AWS",
    match: (h) =>
      has(h, "x-amz-cf-id") ||
      has(h, "x-amzn-requestid") ||
      has(h, "x-amzn-trace-id") ||
      server(h).startsWith("awselb") ||
      server(h) === "amazons3",
    notice: "above_threshold",
    rule: {
      ru: "Если тест выходит за их Stress Test policy — форма Simulated Events не позже чем за 2 недели. DDoS-симуляции — только через одобренных партнёров.",
      en: "If the test goes beyond their Stress Test policy, file the Simulated Events form at least two weeks ahead. DDoS simulations only through approved partners.",
    },
    channel: "https://console.aws.amazon.com/support/contacts#/simulated-events",
    source: "https://aws.amazon.com/ec2/testing/",
    checkedAt: "2026-12-21",
  },
  {
    id: "azure",
    name: "Microsoft Azure",
    match: (h) => has(h, "x-azure-ref") || has(h, "x-ms-request-id"),
    notice: "not_required",
    rule: {
      ru: "Уведомление не требуется: правила разрешают трафик для проверки пиковой ёмкости. DoS и DDoS-симуляции запрещены.",
      en: "No notification required: the rules allow traffic that tests surge capacity. DoS and DDoS simulations are not allowed.",
    },
    source: "https://learn.microsoft.com/en-us/azure/security/fundamentals/pen-testing",
    checkedAt: "2026-12-21",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    match: (h) => has(h, "cf-ray") || server(h) === "cloudflare",
    notice: "not_required",
    rule: {
      ru: "Разрешение на тест своих ресурсов не нужно. Защита от ботов и DDoS может отвечать генератору 403 или 429: на стейджинге заведите правило-исключение. Enterprise — предупредите аккаунт-команду о большом всплеске.",
      en: "No permission needed to test your own resources. Bot and DDoS protection may answer the generator with 403 or 429: add a skip rule on staging. Enterprise: warn your account team about a large surge.",
    },
    source: "https://developers.cloudflare.com/ddos-protection/reference/simulate-ddos-attack/",
    checkedAt: "2026-12-21",
  },
]

/** `headers` — ответ хоста, если его уже спрашивали: до этого платформу выдаёт только имя. */
export const platformOf = (hostname: string, headers: SeenHeaders = {}): Platform | undefined =>
  PLATFORMS.find((platform) => platform.match(headers, hostname))

export type NoticeInput = {
  readonly host: string
  readonly windows: ReadonlyArray<string>
  readonly tz: string | undefined
}

/** Черновик письма хостингу: человек правит и отправляет сам. Английский — у всех платформ из таблицы. */
export function noticeLetter(platform: Platform | undefined, input: NoticeInput, lang: "ru" | "en"): string {
  const when =
    input.windows.length === 0
      ? "[dates and time window, time zone]"
      : `${input.windows.join("; ")} (${input.tz ?? "UTC"})`
  if (platform === undefined && lang === "ru") {
    const okno =
      input.windows.length === 0
        ? "[даты и окно времени, часовой пояс]"
        : `${input.windows.join("; ")} (${input.tz ?? "UTC"})`
    return [
      "Здравствуйте!",
      "",
      `Планируем нагрузочное тестирование своего приложения ${input.host}, размещённого у вас.`,
      "",
      `- Когда: ${okno}`,
      "- Ожидаемая нагрузка: [пиковое число запросов в секунду]",
      "- Источник: облачные генераторы CapacityLab; IP-адреса меняются от прогона к прогону",
      "- Остановка: тест прекращается сам при массовых ошибках; контакт на время теста — [имя, телефон]",
      "",
      "Подскажите, нужно ли что-то согласовать или предупредить заранее?",
      "",
      "[Подпись]",
    ].join("\n")
  }
  const to = platform === undefined ? "your support team" : `${platform.name} support`
  return [
    "Hello,",
    "",
    `We plan a load test of our own application ${input.host}, hosted with you, and would like to ${platform?.notice === "not_required" ? "let you know in advance" : "agree on it in advance"}.`,
    "",
    `- When: ${when}`,
    "- Expected load: [peak requests per second]",
    "- Source: CapacityLab cloud load generators; source IP addresses change between runs (fixed addresses only with a static-egress key)",
    "- Stop: the test stops itself on mass errors; contact during the test: [name, phone]",
    "",
    `Please let us know if ${to} needs anything else from us.`,
    "",
    "[Signature]",
  ].join("\n")
}
