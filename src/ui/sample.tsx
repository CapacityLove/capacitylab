// /account/ui — все компоненты на фикстурах: образец для блокинга и для дизайн-системы (задача 12).
import { Bars, CapacityChart, DeltaChip, Spark } from "./charts"
import { PALETTE, xyOf, type ChartsData as ChartsJson } from "./chart-option"
import { ChartsData, EChart } from "./echart"
import { planLoadOf, scenarioGraphOf, type ScenarioPlan, type SkeletonControls } from "../../shared/views/scenario"
import { PlanLoad, ScenarioGraph } from "./scenario"
import { t, type Lang } from "./i18n"
import { Layout, page } from "./layout"

const sampleControls = (extra: Partial<SkeletonControls> = {}): SkeletonControls => ({
  maxVisits: 100,
  repetition: { kind: "once" },
  onSuccess: [],
  onFailure: [],
  ...extra,
})

/** Образец плана: смесь 70/30, развилка после входа, фоновый пинг. */
export const SAMPLE_PLAN: ScenarioPlan = {
  workflows: [
    {
      id: "browse",
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        { id: "s1", startRateMilli: 7000, rateMilli: 7000 },
        { id: "s2", startRateMilli: 14000, rateMilli: 14000 },
      ],
      program: {
        name: "Browse",
        steps: [
          { stepId: "home", operationId: "home" },
          { stepId: "search", operationId: "search" },
        ],
      },
    },
    {
      id: "buy",
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        { id: "s1", startRateMilli: 3000, rateMilli: 3000 },
        { id: "s2", startRateMilli: 6000, rateMilli: 6000 },
      ],
      program: {
        name: "Buy",
        program: {
          entry: "buy",
          workflows: {
            buy: {
              steps: [
                { kind: "request", request: { stepId: "home", operationId: "home" }, controls: sampleControls() },
                {
                  kind: "request",
                  request: { stepId: "cart", operationId: "cart" },
                  controls: sampleControls({ onSuccess: [{ kind: "end", criteria: [{}] }] }),
                },
                {
                  kind: "request",
                  request: { stepId: "pay", operationId: "pay" },
                  controls: sampleControls({
                    onFailure: [{ kind: "retry", target: { kind: "self" }, retryLimit: 2, criteria: [] }],
                  }),
                },
              ],
            },
          },
          limits: { maxRequests: 10_000 },
        },
      },
    },
  ],
}

export function samplePage(lang: Lang): string {
  const scenario = scenarioGraphOf(SAMPLE_PLAN)
  const nameOf = (operation: string) =>
    ({ home: "Главная", search: "Поиск", cart: "Корзина", pay: "Оплата" })[operation] ?? operation
  const plan = [
    { t: 0, v: 10 },
    { t: 60, v: 10 },
    { t: 60, v: 20 },
    { t: 120, v: 20 },
    { t: 120, v: 40 },
    { t: 180, v: 40 },
  ]
  const fact = plan
    .filter((_, index) => index % 2 === 1)
    .map((point, index) => ({ t: point.t - 30, v: [10, 19.6, 31][index]! }))
  const charts: ChartsJson = {
    lang,
    charts: {
      load: [
        {
          when: {},
          spec: {
            type: "time",
            y: [t(lang, "rps")],
            shade: [{ from: 120, to: 180, label: t(lang, "shortfall") }],
            series: [
              { name: t(lang, "plan"), role: "plan", data: xyOf(plan) },
              { name: t(lang, "fact"), color: PALETTE[0]!, data: xyOf(fact) },
            ],
          },
        },
      ],
    },
  }
  return page(
    <Layout lang={lang} title={t(lang, "uiSample")}>
      <h1>{t(lang, "uiSample")}</h1>
      <section>
        <h2>EChart</h2>
        <ChartsData data={charts} />
        <EChart id="load" data={charts} variants={charts.charts.load} />
      </section>
      <section>
        <h2>ScenarioGraph</h2>
        <ScenarioGraph lang={lang} scenario={scenario} nameOf={nameOf} />
      </section>
      <section>
        <h2>PlanLoad</h2>
        <PlanLoad
          lang={lang}
          stages={planLoadOf(SAMPLE_PLAN, scenario)}
          scenario={scenario}
          mode="operations"
          nameOf={nameOf}
        />
        <PlanLoad
          lang={lang}
          stages={planLoadOf(SAMPLE_PLAN, scenario)}
          scenario={scenario}
          mode="transactions"
          nameOf={nameOf}
        />
      </section>
      <section>
        <h2>CapacityChart</h2>
        <CapacityChart
          lang={lang}
          series={[
            {
              name: "R7",
              points: [
                { rate: 10, value: 120 },
                { rate: 20, value: 140 },
                { rate: 40, value: 210 },
              ],
            },
            {
              name: "R9",
              points: [
                { rate: 10, value: 110 },
                { rate: 20, value: 130 },
                { rate: 38, value: 480 },
              ],
            },
          ]}
        />
      </section>
      <section>
        <h2>Bars</h2>
        <Bars
          items={[
            { label: "browse", share: 70, color: "#4c78a8" },
            { label: "buy", share: 30, color: "#f58518" },
          ]}
        />
      </section>
      <section>
        <h2>Spark · DeltaChip</h2>
        <div class="table-scroll">
          <table>
            <tbody>
              <tr>
                <td>Search</td>
                <td>
                  <Spark values={[200, 210, 230, 250, 270, 300, 320, 340]} />
                </td>
                <td>
                  <DeltaChip pct={13.4} />
                </td>
              </tr>
              <tr>
                <td>Home</td>
                <td>
                  <Spark values={[90, 92, 88, 91, 90, 89, 92, 90]} />
                </td>
                <td>
                  <DeltaChip pct={-2.1} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </Layout>,
  )
}
