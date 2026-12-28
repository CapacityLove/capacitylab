// Страница плана `/account/plans/:digest` (scenario-funnel, задача 4): граф сценария и нагрузка по плану,
// факт — из последнего завершённого прогона ключа с тем же digest. `/account/plans` — тот же вид последнего плана.
import type { PlanLoadStage, Scenario } from "../../shared/views/scenario"
import type { RunSchedule } from "../runs"
import { Icon } from "./icon"
import { t, type Lang } from "./i18n"
import { Layout, page } from "./layout"
import type { ShellView } from "./nav"
import { PlanLoad, ScenarioGraph } from "./scenario"

/**
 * Вариант вида (view-inplace): сервер рисует все варианты, виден тот, что совпал с адресом; клиент
 * (`public/cabinet.js`) переключает их по ссылке с `data-param` без запроса. `when` — параметры адреса.
 */
export function Variant(props: { when: Readonly<Record<string, string>>; on: boolean; children?: unknown }) {
  return (
    <div
      class="view-variant"
      data-variant={Object.entries(props.when)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}
      hidden={!props.on}
    >
      {props.children as never}
    </div>
  )
}

/** Атрибуты ссылки вида: какой параметр адреса она ставит и его значение по умолчанию (тогда параметра нет). */
export const viewLinkAttrs = (param: string, value: string, fallback: string) => ({
  "data-param": param,
  "data-value": value,
  "data-default": fallback,
})

export type PlanView = {
  readonly digest: string
  readonly title?: string
  readonly targets: ReadonlyArray<string>
  readonly price: string
  readonly scenario: Scenario
  readonly stages: ReadonlyArray<PlanLoadStage>
  readonly mode: "operations" | "transactions"
  readonly names: Readonly<Record<string, string>>
  /** Фазы workflow плана: длительность для ряда цифр. */
  readonly schedule: RunSchedule
  /** Промпт «+ План» для агента. */
  readonly prompt: string
  /** TPS факта по ступеням (id фазы → итераций/с), для наложения на нагрузку по плану. */
  readonly fact?: Readonly<Record<string, number>>
}

/** Граф и нагрузка по плану; общий блок страницы плана и вида прогона. */
export function ScenarioBlock(props: {
  lang: Lang
  view: Pick<PlanView, "scenario" | "stages" | "mode" | "names" | "fact">
  modeHref: (mode: "operations" | "transactions") => string
}) {
  const { lang, view } = props
  const nameOf = (operation: string) => view.names[operation] ?? operation
  return (
    <section class="scenario-block">
      <h2>{t(lang, "scenarioGraph")}</h2>
      <ScenarioGraph lang={lang} scenario={view.scenario} nameOf={nameOf} />
      {view.stages.length === 0 ? null : (
        <>
          <header class="chart-block-head">
            <h2>{t(lang, "planLoad")}</h2>
            <nav class="segmented-links">
              {(["operations", "transactions"] as const).map((mode) => (
                <a
                  href={props.modeHref(mode)}
                  aria-current={view.mode === mode ? "true" : undefined}
                  {...viewLinkAttrs("plan", mode, "operations")}
                >
                  {t(lang, mode === "operations" ? "cutOperations" : "transactions")}
                </a>
              ))}
            </nav>
          </header>
          {(["operations", "transactions"] as const).map((mode) => (
            <Variant when={{ plan: mode }} on={view.mode === mode}>
              <PlanLoad
                lang={lang}
                stages={view.stages}
                scenario={view.scenario}
                mode={mode}
                nameOf={nameOf}
                {...(view.fact === undefined ? {} : { fact: view.fact })}
              />
            </Variant>
          ))}
        </>
      )}
    </section>
  )
}

/** Метка плана в заголовке и «Недавних»: «План 8c1e» — первые 4 знака digest без префикса алгоритма. */
export const planLabelOf = (lang: Lang, digest: string): string =>
  `${t(lang, "plan")} ${digest.slice(digest.indexOf(":") + 1, digest.indexOf(":") + 5)}`

/** Длительность плана (конец последней фазы), пик транзакций/с по ступеням и число ступеней. */
export function planFiguresOf(view: Pick<PlanView, "schedule" | "stages">): {
  durationS: number
  peak: number
  stages: number
} {
  const durationS = Math.max(
    0,
    ...view.schedule.flatMap((w) => w.phases.map((p) => p.startsAfterSeconds + p.durationSeconds)),
  )
  const peak = Math.max(0, ...view.stages.map((stage) => stage.workflows.reduce((sum, w) => sum + w.rate, 0)))
  return { durationS, peak, stages: view.stages.length }
}

const minutes = (lang: Lang, seconds: number): string =>
  seconds < 60
    ? `${seconds} ${lang === "ru" ? "с" : "s"}`
    : `${Math.round(seconds / 60)} ${lang === "ru" ? "мин" : "min"}`

const round = (n: number): string => (n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))

/** «+ План»: прозрачная кнопка, по нажатию — поповер с промптом для агента. */
export function NewPlan(props: { lang: Lang; prompt: string }) {
  const { lang } = props
  return (
    <details class="new-plan">
      <summary>
        <Icon name="plus" size={16} /> {t(lang, "plan")}
      </summary>
      <div class="menu">
        <pre>
          <code>{props.prompt}</code>
        </pre>
        <button
          type="button"
          class="icon-button"
          data-copy={props.prompt}
          aria-label={t(lang, "copy")}
          title={t(lang, "copy")}
        >
          <Icon name="copy" size={16} />
        </button>
      </div>
    </details>
  )
}

export function planPage(
  lang: Lang,
  view: PlanView,
  shell: ShellView,
  base = `/account/plans/${encodeURIComponent(view.digest)}`,
): string {
  const figures = planFiguresOf(view)
  const title = view.title ?? planLabelOf(lang, view.digest)
  return page(
    <Layout lang={lang} title={title} shell={shell}>
      <header class="run-head">
        <h1>
          {title} <span class="muted">{view.targets.join(", ")}</span>
        </h1>
        <NewPlan lang={lang} prompt={view.prompt} />
      </header>
      <dl class="figures">
        <div>
          <dt>{t(lang, "planDuration")}</dt>
          <dd>{minutes(lang, figures.durationS)}</dd>
        </div>
        <div>
          <dt>{t(lang, "planPeak")}</dt>
          <dd>{round(figures.peak)} TPS</dd>
        </div>
        <div>
          <dt>{t(lang, "planStages")}</dt>
          <dd>{figures.stages}</dd>
        </div>
        <div>
          <dt>{t(lang, "planPrice")}</dt>
          <dd>
            {t(lang, "upTo")} {view.price}
          </dd>
        </div>
      </dl>
      <ScenarioBlock
        lang={lang}
        view={view}
        modeHref={(mode) =>
          mode === "operations" ? base : `${base}${base.includes("?") ? "&" : "?"}plan=transactions`
        }
      />
    </Layout>,
  )
}
