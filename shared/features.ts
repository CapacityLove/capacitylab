// Стадии возможностей: чей формат ещё меняется, а что убрано. Имена — те же id, что в `requires` плана.
// Возможность, которой здесь нет, общая с первой версии.
import { requirementsOf, REQUIREMENTS } from "./requirements"
import type { LoadPlan } from "./load-plan"

export const PREVIEW_MAX = 20

export type Feature = Readonly<{
  id: string
  /** `preview` — формат может измениться, автор называет её в `preview`; `removed` — её больше нет. */
  stage: "preview" | "stable" | "removed"
  /** Версия CLI, где она появилась. */
  since: string
  removedIn?: string
  /** Что писать вместо убранной. */
  replacement?: string
  summary: string
}>

export const FEATURES: readonly Feature[] = [
  {
    id: "tls-net.proxy-protocol",
    stage: "preview",
    since: "0.40.0",
    summary: "connections.proxyProtocol: a PROXY protocol header before TLS, so a balancer sees the client address",
  },
]

export type PreviewIssue = Readonly<{ code: "preview_unknown" | "preview_removed"; name: string }>

const stageOf = (id: string, table: readonly Feature[]) => table.find((feature) => feature.id === id)

/** Имена, которые согласие называет зря: незнакомые и убранные. */
export const previewIssues = (names: readonly string[], table = FEATURES): readonly PreviewIssue[] =>
  names.flatMap((name): readonly PreviewIssue[] => {
    const feature = stageOf(name, table)
    if (feature?.stage === "removed") return [{ code: "preview_removed", name }]
    return feature === undefined && !Object.hasOwn(REQUIREMENTS, name) ? [{ code: "preview_unknown", name }] : []
  })

/** Названные возможности, которым согласие больше не нужно. */
export const graduated = (names: readonly string[], table = FEATURES): readonly string[] =>
  names.filter((name) => (stageOf(name, table)?.stage ?? "stable") === "stable")

/** Возможности плана, на которые автор ещё не согласился, и шаги, где они нужны. */
export function previewMissing(
  plan: LoadPlan,
  names: readonly string[],
  table = FEATURES,
): ReadonlyArray<readonly [id: string, steps: readonly string[]]> {
  return [...requirementsOf(plan)].filter(([id]) => stageOf(id, table)?.stage === "preview" && !names.includes(id))
}
