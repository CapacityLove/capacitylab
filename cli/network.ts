// Проверки сети прогона поверх готового плана: адреса, имена, TLS.
import { proxyOf } from "../shared/program/proxy.js"
import { targetEntries, targetUrls } from "../shared/target-urls.js"
import { tokenHostIssue } from "../shared/token-host.js"
import { networkInterfaces } from "node:os"
import type { LoadPlan } from "../shared/load-plan.js"
import type { CloudService } from "../shared/program/operation.js"
import { stepsOf } from "../shared/requirements.js"

/** Почему план не поедет: настройки сети, которые противоречат друг другу. */
export const networkIssue = (plan: LoadPlan): string | undefined =>
  proxyIssue(plan) ??
  tokenHostIssue(plan) ??
  unsignedIssue(plan) ??
  cloudAuthIssue(plan) ??
  grpcVersionIssue(plan) ??
  warmupIssue(plan) ??
  channelsIssue(plan) ??
  stepHostIssue(plan) ??
  serverNameIssue(plan)

/** Правила пула цели поверх общих, как их складывает движок. */
const poolOf = (plan: LoadPlan, name: string) => ({ ...plan.pool, ...plan.targetOptions?.[name]?.pool })

/** Общие каналы и соединения на итерацию — разные опыты. */
function channelsIssue(plan: LoadPlan): string | undefined {
  for (const name of Object.keys(plan.targets)) {
    const { channels, maxPerTarget, onStreamLimit } = poolOf(plan, name)
    if (channels === undefined) {
      if (onStreamLimit !== undefined) return "`connections.onStreamLimit` needs `connections.channels`"
      continue
    }
    if (maxPerTarget !== undefined && maxPerTarget > 0)
      return `source ${name}: \`connections.channels\` already says how many connections there are: remove \`maxPerTarget\``
    const own = plan.workflows.find((flow) => flow.deploymentId === name && (flow.connections ?? "shared") !== "shared")
    if (own !== undefined)
      return `workflow ${own.id}: \`connections.mode: ${own.connections}\` opens a connection of its own, and \`channels\` shares them: remove one of them`
  }
  return undefined
}

/** Нагрузка, подготовки и уборки. */
const programsOf = (plan: LoadPlan) =>
  [...plan.workflows, plan.setup, plan.teardown, ...(plan.setups ?? []), ...(plan.teardowns ?? [])].filter(
    (entry) => entry !== undefined,
  )

/** Чего через прокси не бывает. */
function proxyIssue(plan: LoadPlan): string | undefined {
  if (plan.proxies === undefined) return undefined
  for (const [name, url] of targetEntries(plan)) {
    const { urls = [], url: cell } = proxyOf(plan, name) ?? {}
    const entries = programsOf(plan).filter(({ deploymentId }) => deploymentId === name)
    const secure = urls.find((one) => /^https:/iu.test(one))
    const session = stepsOf(entries).find(({ websocket }) => websocket !== undefined)
    if (secure !== undefined && (!url.startsWith("http://") || session !== undefined))
      return `\`proxy: ${secure}\` works only for http:// targets, and ${name} is ${session === undefined ? url : `used over WebSocket in step ${session.stepId}`}: TLS inside TLS is not supported, use an http:// or a socks5:// proxy`
    const announced = plan.workflows.find((flow) => flow.deploymentId === name && flow.sockets?.proxyProtocol)
    if ((urls.length > 0 || cell !== undefined) && announced !== undefined)
      return `workflow ${announced.id}: \`connections.proxyProtocol\` writes its header to the target, and with \`proxy\` the proxy would get it: remove one of them`
  }
  return undefined
}

/** Имя цели через прокси ищет он сам: подмена `hosts` её не коснётся. */
export function proxyWarnings(plan: LoadPlan): string[] {
  const far = Object.keys(plan.targets).filter((name) =>
    proxyOf(plan, name)?.urls?.some((url) => !/^socks5:/iu.test(url)),
  )
  return [
    ...(far.length === 0
      ? []
      : [
          `${far.join(", ")}: the proxy looks up the name of the target, so the engine does not see its address and cannot check it`,
        ]),
    ...(far.length === 0 || plan.hosts === undefined
      ? []
      : ["`hosts` changes no address behind an HTTP or socks5h proxy: the proxy gets the name"]),
  ]
}

function warmupIssue(plan: LoadPlan): string | undefined {
  if ((plan.dns?.warmup?.connections ?? 0) === 0) return undefined
  const alone = plan.workflows.find((workflow) => workflow.connections === "per-iteration")
  return alone === undefined
    ? undefined
    : `workflow ${alone.id}: \`dns.warmup\` opens connections to keep, and \`connections: per-iteration\` opens its own for every iteration: remove one of them`
}

/** gRPC бывает только по HTTP/2. */
function grpcVersionIssue(plan: LoadPlan): string | undefined {
  for (const entry of programsOf(plan)) {
    if (plan.targetOptions?.[entry.deploymentId]?.httpVersion !== "1.1") continue
    const call = stepsOf([entry]).find(({ grpc }) => grpc !== undefined)
    if (call !== undefined) return `step ${call.stepId}: gRPC needs HTTP/2, and its target has \`httpVersion: "1.1"\``
  }
  return undefined
}

/** Без подписи тела запрос защищает только TLS. */
function unsignedIssue(plan: LoadPlan): string | undefined {
  for (const entry of programsOf(plan)) {
    if (new URL(plan.targets[entry.deploymentId] ?? "https://unknown").protocol === "https:") continue
    const step = stepsOf([entry]).find(
      ({ http }) => http?.auth?.type === "aws-sigv4" && http.auth.payload === "unsigned",
    )
    if (step !== undefined) return `step ${step.stepId}: \`payload: unsigned\` works only with an https target`
  }
  return undefined
}

/** Имя сервиса в подписи: чужое AWS отвергнет одним общим 403. */
const SIGNED_AS: Readonly<Partial<Record<CloudService, string>>> = {
  ...{ lambda: "lambda", sqs: "sqs", sns: "sns", kinesis: "kinesis", eventbridge: "events", s3: "s3" },
}
function cloudAuthIssue(plan: LoadPlan): string | undefined {
  const cloud = new Map(plan.operations.map((operation) => [operation.id, operation.cloud]))
  for (const { stepId, operationId, http } of stepsOf(programsOf(plan))) {
    const service = operationId === undefined ? undefined : cloud.get(operationId)
    const name = service === undefined ? undefined : SIGNED_AS[service]
    if (name === undefined) continue
    if (http?.auth?.type !== "aws-sigv4")
      return `step ${stepId}: a call to ${service} is signed: write \`auth: {type: aws-sigv4, service: ${name}, region, accessKeyId, secretAccessKey}\` in \`sources.<name>\` or on the step`
    if (http.auth.service !== name)
      return `step ${stepId}: the signature names the service ${http.auth.service}, and ${service} needs \`service: ${name}\``
  }
  return undefined
}

/** Нагрузка на облако идёт под его правилами: об этом говорит `check`, один раз. */
export function cloudWarnings(operations: ReadonlyArray<Pick<LoadPlan["operations"][number], "cloud">>): string[] {
  const used = new Set(operations.flatMap(({ cloud }) => cloud ?? []))
  return used.size === 0
    ? []
    : [
        `${[...used].sort().join(", ")}: the load goes to a cloud provider; its load-testing policy, quotas and bill are yours to check before the run`,
      ]
}

/** `host` шага называет цель или хост из `allowHosts`: иначе нагрузка ушла бы под чужим именем. */
function stepHostIssue(plan: LoadPlan): string | undefined {
  const nameOf = (text: string) => new URL(`http://${text}`).hostname
  const known = new Set([
    ...targetUrls(plan).map((url) => new URL(url).hostname),
    ...(plan.allowHosts ?? []).map(nameOf),
  ])
  for (const { stepId, http } of stepsOf(programsOf(plan)))
    if (http?.host !== undefined && !known.has(nameOf(http.host)))
      return `step ${stepId}: \`host: ${http.host}\` is neither a target nor in \`allowHosts\`: add it to \`x-capacitylab-load.allowHosts\` if it is yours`
  return undefined
}

/** Соединения делят по адресу: две цели на одном адресе обязаны иметь один TLS и одну версию HTTP. */
function serverNameIssue(plan: LoadPlan): string | undefined {
  const seen = new Map<string, { name: string; tls: string }>()
  for (const [name, url] of targetEntries(plan)) {
    const options = plan.targetOptions?.[name]
    if (options === undefined) continue
    const { origin } = new URL(url)
    const tls = JSON.stringify([options.tls ?? {}, options.httpVersion])
    const other = seen.get(origin)
    if (other !== undefined && other.tls !== tls)
      return `sources ${other.name} and ${name} go to ${origin} with different \`tls\` or \`httpVersion\`: give them the same settings`
    seen.set(origin, { name, tls })
  }
  return undefined
}

/** Предел соединений делится между потоками движка, и потоков не больше, чем соединений. */
export function poolWarnings(plan: LoadPlan): string[] {
  const limits = [plan.pool, ...Object.values(plan.targetOptions ?? {}).map(({ pool }) => pool)]
  const least = Math.min(...limits.map((pool) => pool?.maxPerTarget || Infinity))
  const channels = Math.min(...limits.map((pool) => pool?.channels ?? Infinity))
  return [
    ...(least < 16
      ? [
          `maxPerTarget: ${least}: the run has at most ${least} generator threads, one connection each; requests that find no free connection wait, and the wait is in their latency`,
        ]
      : []),
    ...(channels < 16
      ? [`channels: ${channels}: the run has at most ${channels} generator threads, one connection each`]
      : []),
    ...(channels === 1 && plan.dns?.select === "roundRobin"
      ? ["channels: 1 with dns.select: roundRobin: every call goes over one connection, so to one address"]
      : []),
  ]
}

/** `only6` на машине без выхода по IPv6: каждый запрос кончится отказом сети. */
export function familyWarnings(plan: LoadPlan, interfaces = networkInterfaces()): string[] {
  if (plan.dns?.family !== "only6") return []
  const global = Object.values(interfaces).some((list) =>
    list?.some(({ family, internal, address }) => family === "IPv6" && !internal && !address.startsWith("fe80:")),
  )
  return global
    ? []
    : ["dns.family: only6, and this machine has no global IPv6 address: a local run will not reach the target"]
}

/** WebSocket открывается по HTTP/1.1, и `httpVersion: "2"` на той же цели его не касается. */
export function httpVersionWarnings(plan: LoadPlan): string[] {
  return Object.entries(plan.targetOptions ?? {}).flatMap(([name, { httpVersion }]) => {
    if (httpVersion !== "2") return []
    const steps = programsOf(plan)
      .filter(({ deploymentId }) => deploymentId === name)
      .flatMap((entry) => stepsOf([entry]))
      .filter(({ websocket }) => websocket !== undefined)
      .map(({ stepId }) => stepId)
    return steps.length === 0
      ? []
      : [`httpVersion: "2" of ${name} is not for WebSocket: ${[...new Set(steps)].join(", ")} connects over HTTP/1.1`]
  })
}
