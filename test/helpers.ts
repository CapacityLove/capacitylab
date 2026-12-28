import { env } from "cloudflare:workers"
import { handle } from "../src/app"
import type { DestroyOptions, GeneratorJob, Launcher, StartOutcome } from "../src/fly"
import { hostProver } from "../src/proof"
import { modelCredits } from "./model-credits"
import { coordinatorPorts } from "../src/coordinator"
import { CreditsUnavailable, InviteId, InviteKey, KeyId } from "../shared/credits"
import { AccessKeyId } from "../shared/access"
import { randomToken, sha256Hex } from "../src/http"
import { and, asc, eq } from "drizzle-orm"
import { summaryNumbersOf } from "../src/parts"
import type { Summary } from "../src/schema"
import { summaryOfRun } from "../src/summary-store"
import { accessKeys, authUsers, dbOf, ledger, runs, scheduledRuns } from "../src/db"
import { authOf, SESSION_COOKIE } from "../src/sign-in/auth"
import { makeSignature } from "better-auth/crypto"

/** D1 тестов построителем drizzle: проверки и подготовка данных пишутся по схеме, а не текстом SQL. */
export const db = dbOf(env.DB)

/** Отложенный запуск прямо в D1: без своих полей — ждёт старта через час от `now`. */
export const addSchedule = (
  row: Pick<typeof scheduledRuns.$inferInsert, "id" | "keyId"> & Partial<typeof scheduledRuns.$inferInsert>,
  now = Date.now(),
) =>
  db.insert(scheduledRuns).values({
    idempotencyKey: row.id,
    specHash: "h",
    origin: ORIGIN,
    startAt: now + 3_600_000,
    deadline: now + 7_200_000,
    status: "scheduled",
    createdAt: now,
    updatedAt: now,
    ...row,
  })

/** Id ключа main счёта. */
export const mainAccessKeyId = async (keyId: string) =>
  (await db
    .select({ id: accessKeys.id })
    .from(accessKeys)
    .where(and(eq(accessKeys.keyId, keyId), eq(accessKeys.isMain, true)))
    .get())!.id

/** Строка отложенного запуска в D1; тест знает, что она есть. */
export const scheduleRow = async (id: string) =>
  (await db.select().from(scheduledRuns).where(eq(scheduledRuns.id, id)).get())!

/** Описание прогона после `change`: тест правит его в JS, а не JSON-функциями SQLite. */
export const specPatched = async (id: string, change: (spec: Record<string, unknown>) => Record<string, unknown>) =>
  JSON.stringify(change(JSON.parse((await runRow(id))!.spec) as Record<string, unknown>))

/** Положить сводку прогона в R2 как она есть; ответ — ссылка для строки `runs` или `run_parts`. */
export const storeRawSummary = async (runId: string, text: string) => {
  const summaryKey = `summaries/test/${runId}/${crypto.randomUUID()}.json`
  await env.REPORTS.put(summaryKey, text)
  return { summaryKey }
}

/** Сводка в R2 и колонки `runs`, которые пишутся вместе со ссылкой на неё. */
export const storeSummary = async (runId: string, value: unknown) => ({
  ...(await storeRawSummary(runId, JSON.stringify(value))),
  ...summaryNumbersOf(value as Summary),
})

/** Сводка прогона из R2: то, что записал Worker. */
export const storedSummaryOf = async (runId: string) => (await summaryOfRun(env.REPORTS, (await runRow(runId))!)) as any

/** Строка прогона в D1 (undefined — нет такого). */
export const runRow = (id: string) => db.select().from(runs).where(eq(runs.id, id)).get()

export const ORIGIN = "https://edge.test"
export const OPERATOR = "test-operator-token"

/**
 * Поддельная сеть целей для подтверждения хоста: файлы по полному URL (строка — тело ответа 200,
 * число — код ответа без тела), заголовки ответов по origin и TXT-записи, отдаваемые как DNS-over-HTTPS JSON.
 */
export function fakeWeb() {
  const files = new Map<string, string | number>()
  const txt = new Map<string, string[]>()
  /** Заголовки ответов хоста по origin: по ним страница инвайта узнаёт хостинг. */
  const served = new Map<string, Record<string, string>>()
  const fetched: string[] = []
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    fetched.push(url.href)
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name") ?? ""
      const answer = (txt.get(name) ?? []).map((value) => ({ name, type: 16, TTL: 60, data: JSON.stringify(value) }))
      return Response.json({ Status: answer.length === 0 ? 3 : 0, Answer: answer })
    }
    const file = files.get(url.href)
    const headers = served.get(url.origin) ?? {}
    if (typeof file === "string") return new Response(file, { headers })
    return new Response(null, { status: file ?? 404, headers })
  }) as typeof fetch
  return { files, txt, served, fetched, fetcher }
}

/** Поддельный запускатель машин: запоминает вызовы, исход задаётся тестом. */
export function fakeLauncher(outcome: StartOutcome["kind"] = "started") {
  const web = fakeWeb()
  const state = {
    outcome,
    started: [] as GeneratorJob[],
    destroyed: [] as string[],
    destroyedOptions: [] as Array<{ runId: string; options?: DestroyOptions }>,
    destroyFails: false,
    web,
  }
  const launcher: Launcher = {
    async start(job) {
      state.started.push(job)
      if (state.outcome === "started") return { kind: "started", machineId: `m-${state.started.length}` }
      return { kind: state.outcome, reason: "fake" }
    },
    async destroy(runId, options) {
      if (state.destroyFails) throw new Error("fly is down")
      state.destroyed.push(runId)
      state.destroyedOptions.push({ runId, options })
    },
  }
  const credits = modelCredits(env.DB)
  // RunCoordinator зовёт модель и Fly сам: в тесте — те же порты, что у запросов этого теста; addAccessKey — тоже.
  coordinatorPorts.credits = () => credits
  coordinatorPorts.launcher = () => launcher
  testModel = credits
  return { launcher, credits, state, prove: hostProver(web.fetcher) }
}

export type Fake = ReturnType<typeof fakeLauncher>

/** Та же подделка, но модель счёта не отвечает: каждый вызов порта — `CreditsUnavailable`. */
export const withCreditsDown = (fake: Fake): Fake => {
  const down = () => Promise.reject(new CreditsUnavailable(null, "credits are down in this test"))
  return {
    ...fake,
    credits: {
      grant: down,
      returnPurchase: down,
      balance: down,
      issueInvite: down,
      revokeInvite: down,
      // Инвайт читается до выдачи: модель, что не отвечает, не знает и его.
      claimInvite: down,
      inviteCard: down,
      launch: down,
      abandonLaunch: down,
      closeRun: down,
      claimPart: down,
      endPart: down,
      awaitStart: down,
      startRun: down,
      requestStop: down,
      confirmMachinesGone: down,
      compensateRun: down,
      runState: down,
      access: { send: down, accountCheck: down, keyCheck: down },
      schedules: {
        make: down,
        cancel: down,
        claim: down,
        start: down,
        refuse: down,
        stopProgram: down,
        planStep: down,
      },
    },
  }
}

/** Человек входа `user_…` с подтверждённой почтой; был с другой почтой — меняет её. */
export async function person(userId: string, email = `${userId.replace(/^user_/, "")}@example.com`): Promise<void> {
  const at = new Date()
  const address = email.toLowerCase()
  await db
    .insert(authUsers)
    .values({ id: userId, name: "", email: address, emailVerified: true, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({ target: authUsers.id, set: { email: address } })
}

/** Cookie новой сессии человека `user_<name>`: подпись и строка в D1 — те же, что ставит настоящий вход. */
export async function signedIn(name: string, email?: string, of: Env = env): Promise<string> {
  await person(`user_${name}`, email)
  const context = await authOf(of)!.$context
  const session = await context.internalAdapter.createSession(`user_${name}`)
  return `${SESSION_COOKIE}=${encodeURIComponent(`${session.token}.${await makeSignature(session.token, of.AUTH_SECRET)}`)}`
}

/** Оператор привязывает счёт к человеку (его заводим, если нет). */
export async function linkUser(fake: Fake, keyId: string, userId: string) {
  await person(userId)
  return call(fake, "POST", `/admin/keys/${keyId}/user`, { token: OPERATOR, body: { user_id: userId } })
}

const seconds = (duration: unknown) => Number.parseInt(String(duration), 10)

/**
 * Тестовая заготовка (прежний формат сценариев, в котором написаны тестовые прогоны) → план
 * `capacitylab.load-plan/1`, который один принимает POST /runs (задача 13b). Поля, которых у плана нет,
 * остаются как есть, и Worker отказывает им схемой, как отказывал раньше.
 */
export function planOfFixture(spec: Record<string, any>): Record<string, unknown> {
  const {
    schema: _schema,
    harnessVersion: _harness,
    targetProvider: _provider,
    targetBaseUrls,
    hosts,
    scenarios,
    setup,
    teardown,
    secrets,
    ...rest
  } = spec
  const role = (entry: any) =>
    entry == null ? entry : { id: entry.id, deploymentId: entry.deploymentId, program: entry.businessOperation }
  const workflows = (scenarios as Array<Record<string, any>>).map((scenario) => {
    const {
      id,
      deploymentId,
      operationId,
      businessOperation,
      background,
      connections,
      executor,
      timeUnit: _unit,
      startRate,
      stages,
      phases: givenPhases,
      preAllocatedVUs: _pre,
      maxVUs,
      vus: _vus,
      iterations: _it,
      startVUs: _start,
      closed,
      gracefulStopSeconds,
      ...extra
    } = scenario
    let arrivals: Record<string, unknown>
    let phases: Array<Record<string, number | string>>
    if (executor === "shared-iterations") {
      arrivals = { kind: "once" }
      phases = [
        {
          id: "smoke",
          startsAfterSeconds: 0,
          durationSeconds: 1,
          startRateMilli: 0,
          rateMilli: 0,
        },
      ]
    } else {
      let offset = 0
      let previous = startRate ?? 0
      phases =
        givenPhases?.map((phase: any) => ({
          id: phase.phaseId,
          startsAfterSeconds: phase.startsAfterSeconds,
          durationSeconds: phase.durationSeconds,
          startRateMilli: phase.startRateMilliRps,
          rateMilli: phase.rateMilliRps,
        })) ??
        (stages as Array<{ duration: string; target: number }>).map((stage, index) => {
          const durationSeconds = seconds(stage.duration)
          const rate = executor === "ramping-vus" ? 0 : stage.target
          const phase = {
            id: `stage_${index + 1}`,
            startsAfterSeconds: offset,
            durationSeconds,
            startRateMilli: previous,
            rateMilli: rate,
          }
          offset += durationSeconds
          previous = rate
          return phase
        })
      if (executor === "ramping-vus") {
        const ramp = stages.length > 1 ? seconds(stages[0].duration) : 0
        arrivals = {
          kind: "closed",
          maxRateMilli: closed.maxRateMilli,
          thinkMinMs: closed.thinkMinMs,
          thinkMaxMs: closed.thinkMaxMs,
          rampUpSeconds: ramp,
          holdSeconds: seconds(stages.at(-1).duration),
        }
      } else {
        arrivals = { kind: "open" }
      }
    }
    return {
      id,
      deploymentId,
      operationId,
      program: businessOperation,
      role: background === true ? "background" : "load",
      arrivals,
      phases,
      maxInFlight: maxVUs ?? 1,
      drainSeconds: gracefulStopSeconds ?? 0,
      ...(connections === undefined ? {} : { connections }),
      ...extra,
    }
  })
  return {
    schema: "capacitylab.load-plan/1",
    ...rest,
    targets: targetBaseUrls,
    ...(hosts === undefined || Object.keys(hosts).length === 0 ? {} : { hosts }),
    secrets: secrets ?? [],
    ...(setup === undefined ? {} : { setup: role(setup) }),
    ...(teardown === undefined ? {} : { teardown: role(teardown) }),
    workflows,
  }
}

const STATUS_OK = [{ left: "$statusCode", op: "==", right: 200 }]
const programOfFixture = (program: any) =>
  Array.isArray(program?.steps)
    ? { ...program, steps: program.steps.map((step: any) => ({ successCriteria: STATUS_OK, ...step })) }
    : program
const roleOfFixture = (role: any) =>
  role?.program === undefined ? role : { ...role, program: programOfFixture(role.program) }

/** Дописать плану теста поля, которые компилятор пишет всегда, а тесту не важны: заданное тестом не меняется. */
export const completePlan = (plan: any): any =>
  plan?.schema !== "capacitylab.load-plan/1"
    ? plan
    : {
        ...plan,
        ...(Array.isArray(plan.operations)
          ? {
              operations: plan.operations.map((operation: any) => ({
                expectedStatuses: [200],
                responseChecks: [],
                businessRefusals: [],
                ...operation,
              })),
            }
          : {}),
        ...(plan.setup === undefined ? {} : { setup: roleOfFixture(plan.setup) }),
        ...(plan.teardown === undefined ? {} : { teardown: roleOfFixture(plan.teardown) }),
        ...(Array.isArray(plan.workflows) ? { workflows: plan.workflows.map(roleOfFixture) } : {}),
      }
export const wirePlanOf = (spec: any) => completePlan(isFixtureSpec(spec) ? planOfFixture(spec) : spec)

const isFixtureSpec = (value: any) =>
  value?.schema === "capacitylab.test-fixture-spec" && Array.isArray(value.scenarios)

/** Тело POST /runs из тестов: тестовые заготовки переводятся в планы (planOfFixture). */
export function wireBodyOf(body: any): unknown {
  if (body === null || typeof body !== "object") return body
  return {
    ...body,
    ...(body.spec === undefined ? {} : { spec: wirePlanOf(body.spec) }),
    ...(Array.isArray(body.program?.steps)
      ? {
          program: {
            ...body.program,
            steps: body.program.steps.map((step: any) => ({ ...step, spec: wirePlanOf(step.spec) })),
          },
        }
      : {}),
  }
}

export async function call(
  fake: Fake,
  method: string,
  path: string,
  options: {
    token?: string
    body?: unknown
    headers?: Record<string, string>
    now?: number
    env?: typeof env
    rawBody?: boolean
  } = {},
) {
  if (method === "POST" && (path === "/runs" || path === "/plans/preview") && options.rawBody !== true)
    options = { ...options, body: wireBodyOf(options.body) }
  const response = await handle(
    new Request(ORIGIN + path, {
      method,
      headers: {
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    options.env ?? env,
    fake,
    options.now,
    fake.prove,
  )
  const text = await response.text()
  let body: any = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: response.status, body, headers: response.headers }
}

/**
 * Машина забирает задание (`GET <path>`) и, как движок без setup, сразу начинает нагрузку: первый снимок хода
 * (`elapsed_s: 0`) назначает начало нагрузки прогона на одной машине — с него идёт списание (setup бесплатный).
 * Части под RunCoordinator стартуют по его барьеру, им снимок не шлётся.
 */
export async function claim(fake: Fake, path: string, options: Parameters<typeof call>[3] = {}) {
  const job = await call(fake, "GET", path, options)
  if (job.status === 200 && job.body.coordinator !== true) {
    const started = await call(fake, "PUT", path.replace(/\/job$/, "/progress"), { ...options, body: loadStarted })
    if (started.status !== 200) throw new Error("load start: " + JSON.stringify(started.body))
  }
  return job
}

/** Первый снимок хода: нагрузка только началась. */
export const loadStarted = {
  schema: "capacitylab.progress/2",
  elapsed_s: 0,
  iterations: 0,
  in_flight: 0,
  sent: 0,
  failed: 0,
}

/**
 * Инвайт без почты, как выпущенные до #256 (`POST /admin/invites` теперь требует почту): гостевой путь страницы
 * инвайта есть только у таких. Выпускает модель, строку `invites` пишет её проекция.
 */
export async function issueOpenInvite(
  fake: Fake,
  terms: {
    label: string
    maxRps: number
    maxDurationS: number
    credits: number
    maxUses: number
    expiresInDays?: number
  },
  now: number,
): Promise<{ token: string; inviteId: InviteId }> {
  const token = `open${crypto.randomUUID().replaceAll("-", "")}`
  const inviteId = InviteId.make(`inv_${crypto.randomUUID().slice(0, 8)}`)
  await fake.credits.issueInvite({
    key: InviteKey.make(await sha256Hex(token)),
    inviteId,
    label: terms.label,
    maxRps: terms.maxRps,
    maxDurationS: terms.maxDurationS,
    maxConcurrentRuns: 5,
    credits: terms.credits,
    maxUses: terms.maxUses,
    expiresAt: now + (terms.expiresInDays ?? 7) * 86_400_000,
    emailKey: null,
    at: now,
  })
  return { token, inviteId }
}

export async function issueKey(fake: Fake, overrides: Record<string, unknown> = {}) {
  const issued = await call(fake, "POST", "/admin/keys", {
    token: OPERATOR,
    body: { label: "test", hosts: ["shop.example.com"], max_rps: 50, max_duration_s: 60, credits: 10, ...overrides },
  })
  if (issued.status !== 201) throw new Error(`issue failed: ${JSON.stringify(issued.body)}`)
  return issued.body as { key_id: string; key: string }
}

export type SpecOptions = {
  origin?: string
  path?: string
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
  headers?: Record<string, string>
  rps?: number
  duration_s?: number
  maxVUs?: number
  smoke?: boolean
  hosts?: Record<string, string>
  requiredSecretEnv?: string[]
  secrets?: Record<string, string>
  extraSpec?: Record<string, unknown>
  extraTop?: Record<string, unknown>
  /** closed-модель: ramping-vus с потолком частоты вместо ramping-arrival-rate. */
  closed?: { users: number; maxRateMilli: number }
}

export const spec = (opts: SpecOptions = {}) => {
  const origin = opts.origin ?? "https://shop.example.com"
  const rps = opts.rps ?? 20
  const durationS = opts.duration_s ?? 30
  const maxVUs = opts.maxVUs ?? (opts.smoke ? 1 : 40)
  const scenario = opts.closed
    ? {
        id: "browse",
        deploymentId: "target",
        operationId: "op_cart",
        executor: "ramping-vus",
        startVUs: opts.closed.users,
        stages: [{ duration: `${durationS}s`, target: opts.closed.users }],
        maxVUs: opts.closed.users,
        closed: { maxRateMilli: opts.closed.maxRateMilli, thinkMinMs: 0, thinkMaxMs: 0 },
        gracefulStopSeconds: 10,
        businessOperation: { id: "browse", name: "Browse cart", steps: [{ stepId: "step1", operationId: "op_cart" }] },
      }
    : opts.smoke
      ? {
          id: "browse",
          deploymentId: "target",
          operationId: "op_cart",
          executor: "shared-iterations",
          vus: 1,
          iterations: 1,
          maxVUs,
          businessOperation: {
            id: "browse",
            name: "Browse cart",
            steps: [{ stepId: "step1", operationId: "op_cart" }],
          },
        }
      : {
          id: "browse",
          deploymentId: "target",
          operationId: "op_cart",
          executor: "ramping-arrival-rate",
          timeUnit: "1000s",
          startRate: Math.round(rps * 1000),
          stages: [{ duration: `${durationS}s`, target: Math.round(rps * 1000) }],
          preAllocatedVUs: Math.min(maxVUs, 10),
          maxVUs,
          businessOperation: {
            id: "browse",
            name: "Browse cart",
            steps: [{ stepId: "step1", operationId: "op_cart" }],
          },
        }

  return {
    spec: {
      schema: "capacitylab.test-fixture-spec",
      compilerVersion: "test-1",
      harnessVersion: "test-1",
      loadPlanDigest: "digest-cart-v1",
      targetBaseUrls: { target: origin },
      hosts: opts.hosts ?? {},
      operations: [
        {
          id: "op_cart",
          method: opts.method ?? "GET",
          path: opts.path ?? "/api/cart",
          headers: opts.headers ?? {},
        },
      ],
      requiredSecretEnv: opts.requiredSecretEnv ?? [],
      correlation: {
        profile: "capacitylab_target_telemetry",
        traceContext: "w3c",
        loadRunIdHeader: "x-capacitylab-load-run-id",
      },
      scenarios: [scenario],
      ...opts.extraSpec,
    },
    // Регион называет каждый запрос: умолчания у сервиса нет.
    region: "fra",
    ...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
    ...opts.extraTop,
  }
}

export const startRun = (fake: Fake, key: string, idempotencyKey: string, body: unknown = spec(), now?: number) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idempotencyKey }, now })

export const ledgerOf = (keyId: string) =>
  db
    .select({ amount: ledger.amount, kind: ledger.kind, ref: ledger.ref })
    .from(ledger)
    .where(eq(ledger.keyId, keyId))
    .orderBy(asc(ledger.id))

export const balanceOf = async (keyId: string) => (await ledgerOf(keyId)).reduce((sum, row) => sum + row.amount, 0)

export const summary = {
  schema: "capacitylab.summary/2" as const,
  precision: "exact" as const,
  requests: 600,
  failed_rate: 0.01,
  unsent_dispatch: 0,
  unsent_slot: 0,
  rps_actual: 20,
  duration_s: 30,
  latency_ms: { avg: 40, min: 5, med: 38, p90: 70, p95: 88, p99: 130, max: 400 },
  statuses: { "2xx": 594, "5xx": 6 },
}

/** Ещё один ключ счёта — прямо в D1 (тестам прав и срока не нужен API ключей). */
/** Модель последнего `fakeLauncher()`: ключи теста выпускает она, как выпустил бы `POST /keys`. */
let testModel: ReturnType<typeof modelCredits> | undefined

export async function addAccessKey(
  keyId: string,
  scopes: ReadonlyArray<string>,
  options: { expiresAt?: number | null; revokedAt?: number | null } = {},
) {
  const secret = `cl_${randomToken(32)}`
  const id = AccessKeyId.make(`ak_${randomToken(8)}`)
  const at = Date.now()
  const sent = (tag: string) => ({ by: "operator", requestId: `${tag}:${id}` })
  const credits = testModel
  if (credits === undefined) throw new Error("addAccessKey: call fakeLauncher() first")
  const issued = await credits.access.send({
    _tag: "IssueAccessKey",
    keyId: KeyId.make(keyId),
    accessKeyId: id,
    scopes: JSON.stringify(scopes),
    expiresAt: options.expiresAt ?? null,
    label: scopes.join(" "),
    keyHash: await sha256Hex(secret),
    hint: secret.slice(-4),
    at,
    ...sent("issue"),
  })
  if (issued._tag !== "Done") throw new Error(`addAccessKey: ${issued.reason}`)
  if (options.revokedAt != null) {
    const revoked = await credits.access.send({
      _tag: "RevokeAccessKey",
      keyId: KeyId.make(keyId),
      accessKeyId: id,
      at: options.revokedAt,
      ...sent("revoke"),
    })
    if (revoked._tag !== "Done") throw new Error(`addAccessKey: ${revoked.reason}`)
  }
  return { id: id as string, secret }
}

/** Данные графиков страницы (`#charts-data`, ECharts). */
export function chartsOf(html: string): import("../src/ui/chart-option").ChartsData {
  const match = /<script type="application\/json" id="charts-data">(.*?)<\/script>/s.exec(html)
  if (match === null) throw new Error("no charts-data")
  return JSON.parse(match[1]!)
}

/** График `id` в виде страницы (или заданном): выбранный вариант. */
export function chartOf(
  html: string,
  id: string,
  view?: Record<string, string>,
): import("../src/ui/chart-option").ChartSpec | undefined {
  const data = chartsOf(html)
  return data.charts[id]?.find((v) =>
    Object.entries(v.when).every(([k, value]) => ({ ...data.view, ...view })[k] === value),
  )?.spec
}

/** Имена рядов графика. */
export const seriesNamesOf = (spec: import("../src/ui/chart-option").ChartSpec | undefined): string[] =>
  spec === undefined
    ? []
    : spec.type === "time"
      ? spec.series.map((s) => s.name)
      : (spec.series ?? []).map((s) => s.name)
