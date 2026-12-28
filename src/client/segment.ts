// Отрезок прогона на странице: таблицы под графиками и поля вида. Числа считает shared/analysis/segment.ts, вид живёт в
// адресе после `#`: серверу он не нужен, ссылка с ним открывает то же самое.
import {
  percentilesOf,
  segmentAxes,
  type SegmentData,
  segmentOf,
  type SegmentView,
  snap,
} from "../../shared/analysis/segment"

const WORDS = {
  ru: {
    title: "Отрезок, не итог прогона",
    hint: "Выделите отрезок мышью на графике или введите секунды от начала нагрузки. Esc снимает выделение.",
    from: "с, с",
    to: "по, с",
    clear: "Снять",
    percentiles: "Перцентили",
    axis: "Вторая ось",
    none: "нет",
    steps: "Шаги",
    about: (step: number) =>
      `приблизительно, точка = ${step} с; границы сдвинуты к точкам. Вердикт прогона отрезок не меняет.`,
    lost: "Времени ответа нет: ряды сводки ужаты.",
    requests: "Запросов",
    errors: "Ошибки",
    rate: "Запросов/с",
    worst: "Худший p95 точки, мс",
    ms: "мс",
  },
  en: {
    title: "A stretch, not the result of the run",
    hint: "Drag over a chart, or type seconds from the start of the load. Esc clears the stretch.",
    from: "from, s",
    to: "to, s",
    clear: "Clear",
    percentiles: "Percentiles",
    axis: "Second axis",
    none: "none",
    steps: "Steps",
    about: (step: number) =>
      `approximate, a point = ${step} s; the edges moved to the points. The verdict of the run does not change.`,
    lost: "No response times: the series of the summary were reduced.",
    requests: "Requests",
    errors: "Errors",
    rate: "Requests/s",
    worst: "Worst p95 of a point, ms",
    ms: "ms",
  },
} as const

/** Подпись ряда второй оси. */
export const axisWord = (lang: "ru" | "en", axis: string): string =>
  axis === "rps"
    ? WORDS[lang].rate
    : axis === "errors"
      ? `${WORDS[lang].errors}, %`
      : axis === "in_flight"
        ? lang === "ru"
          ? "В полёте"
          : "In flight"
        : axis.startsWith("custom:")
          ? axis.slice("custom:".length)
          : `${axis}, ${WORDS[lang].ms}`

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: ReadonlyArray<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props)
  el.append(...children)
  return el
}

const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) =>
  make("div", { className: "table-scroll" }, [
    make("table", { className: "operations wide" }, [
      make("thead", {}, [
        make(
          "tr",
          {},
          head.map((text) => make("th", { scope: "col", textContent: text })),
        ),
      ]),
      make(
        "tbody",
        {},
        rows.map(([name, ...cells]) =>
          make("tr", {}, [
            make("th", { scope: "row", textContent: name!, title: name! }),
            ...cells.map((text) => make("td", { textContent: text })),
          ]),
        ),
      ),
    ]),
  ])

/** Перерисовать панель; `change` кладёт новый вид в адрес. Поле, в котором печатают, остаётся на месте. */
export function renderSegment(
  panel: HTMLElement,
  data: SegmentData,
  view: SegmentView,
  lang: "ru" | "en",
  change: (view: SegmentView) => void,
): void {
  const word = WORDS[lang]
  if (panel.dataset.ready === undefined) {
    panel.dataset.ready = ""
    panel.replaceChildren(
      make("header", {}, [make("h2", { textContent: word.title })]),
      make("p", { className: "muted", textContent: word.hint }),
      make("div", { className: "segment-fields" }),
      make("div", { className: "segment-out" }),
    )
    panel.lastElementChild!.setAttribute("aria-live", "polite")
  }
  panel.hidden = false
  const { t: _t, axis2: _axis, ...bare } = view
  const axis = view.axis2 === undefined ? {} : { axis2: view.axis2 }
  const span = view.t === undefined ? {} : { t: view.t }
  const number = (value: number | undefined, label: string) =>
    make("input", {
      type: "number",
      min: "0",
      step: "any",
      value: value === undefined ? "" : String(value),
      ariaLabel: label,
    })
  const from = number(view.t?.[0], word.from)
  const to = number(view.t?.[1], word.to)
  const commit = () => {
    if (from.value === "" || to.value === "") return
    const t = snap(data, Number(from.value), Number(to.value))
    change({ ...bare, ...axis, ...(t === undefined ? {} : { t }) })
  }
  from.addEventListener("change", commit)
  to.addEventListener("change", commit)
  const percentiles = make("input", { type: "text", value: view.p.join(", ") })
  percentiles.addEventListener("change", () => change({ ...view, p: percentilesOf(percentiles.value) }))
  const second = make("select", {}, [
    make("option", { value: "", textContent: word.none }),
    ...segmentAxes(data).map((name) => make("option", { value: name, textContent: axisWord(lang, name) })),
  ])
  second.value = view.axis2 ?? ""
  second.addEventListener("change", () =>
    change({ ...bare, ...span, ...(second.value === "" ? {} : { axis2: second.value }) }),
  )
  const clear = make("button", { type: "button", className: "outline-button", textContent: word.clear })
  clear.disabled = view.t === undefined
  clear.addEventListener("click", () => change({ ...bare, ...axis }))
  const steps = make("details", { className: "view-menu" }, [
    make("summary", { textContent: view.steps.length === 0 ? word.steps : `${word.steps}: ${view.steps.length}` }),
    make(
      "div",
      { className: "menu" },
      data.steps.map((name) => {
        const box = make("input", { type: "checkbox", checked: view.steps.includes(name) })
        box.addEventListener("change", () =>
          change({ ...view, steps: box.checked ? [...view.steps, name] : view.steps.filter((one) => one !== name) }),
        )
        return make("label", {}, [box, name])
      }),
    ),
  ])
  const fields = panel.querySelector(".segment-fields")!
  const place = [...fields.querySelectorAll("input,select,button,summary")].indexOf(document.activeElement!)
  steps.open = fields.querySelector("details")?.open ?? false
  fields.replaceChildren(
    make("label", {}, [word.from, from]),
    make("label", {}, [word.to, to]),
    clear,
    make("label", {}, [word.percentiles, percentiles]),
    make("label", {}, [word.axis, second]),
    ...(data.steps.length === 0 ? [] : [steps]),
  )
  if (place >= 0) (fields.querySelectorAll<HTMLElement>("input,select,button,summary")[place] ?? clear).focus()

  const out = panel.querySelector(".segment-out")!
  const segment = segmentOf(data, view)
  if (segment === undefined) return out.replaceChildren()
  const about = (value: number, digits = 0) =>
    `≈${value.toLocaleString(lang, { maximumFractionDigits: value < 10 ? Math.max(digits, 2) : digits })}`
  const share = (failed: number, requests: number) =>
    requests === 0 ? "—" : `≈${((failed / requests) * 100).toLocaleString(lang, { maximumFractionDigits: 2 })} %`
  const lost = segment.requests > 0 && segment.latency.some(({ ms }) => ms === null)
  out.replaceChildren(
    make("p", {
      className: "muted",
      textContent: `${segment.from}–${segment.to} ${lang === "ru" ? "с" : "s"} · ${word.about(segment.step)}`,
    }),
    make(
      "dl",
      { className: "figures" },
      [
        [word.requests, about(segment.requests)],
        [word.rate, about(segment.rate, 1)],
        [word.errors, share(segment.failed, segment.requests)],
        ...segment.latency.map(({ p, ms }) => [`p${p}, ${word.ms}`, ms === null ? "—" : about(ms, 1)]),
      ].map(([name, value]) =>
        make("div", {}, [make("dt", { textContent: name! }), make("dd", { textContent: value! })]),
      ),
    ),
    ...(lost ? [make("p", { className: "muted", textContent: word.lost })] : []),
    ...(segment.steps.length === 0
      ? []
      : [
          table(
            [word.steps, word.requests, word.errors, word.worst],
            segment.steps.map((row) => [
              row.name,
              about(row.requests),
              share(row.failed, row.requests),
              row.worst === null ? "—" : about(row.worst, 1),
            ]),
          ),
        ]),
  )
}
