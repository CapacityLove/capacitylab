// Неделя расписания (schedule-timeline): EventCalendar рисует события из JSON-блока страницы; таблица без JS
// скрывается, когда календарь встал. Навигация по неделям — ссылками сервера, а не кнопками календаря.
const data = JSON.parse(document.getElementById("week-data")?.textContent ?? "null")
const root = document.getElementById("week-calendar")
const pad = (n) => String(n).padStart(2, "0")
const localInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
const localEvent = (d) => localInput(d).replace("T", " ")
const dialog = document.getElementById("slot")
const planSelect = dialog?.querySelector("select[name=digest]")
const startInput = dialog?.querySelector("input[name=start]")
let calendar
let draftAt
let draftResource

// «Пт 18 дек, 02:00» — заголовок поповера по началу слота.
const slotTitle = (d) => {
  const locale = data?.locale ?? "ru"
  const part = (options) => d.toLocaleDateString(locale, options).replace(/\./g, "")
  const weekday = part({ weekday: "short" })
  const date = locale === "ru" ? `${d.getDate()} ${part({ month: "short" })}` : `${part({ month: "short" })} ${d.getDate()}`
  return `${weekday[0].toUpperCase()}${weekday.slice(1)} ${date}, ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const planSeconds = () => Number(planSelect?.selectedOptions[0]?.dataset.duration ?? 3600) || 3600

// Черновик «Новый прогон» на сетке: начало слота и длительность выбранного плана.
function drawDraft() {
  if (!calendar || draftAt === undefined) return
  calendar.removeEventById("draft")
  const end = new Date(draftAt.getTime() + planSeconds() * 1000)
  calendar.addEvent({ id: "draft", start: localEvent(draftAt), end: localEvent(end), title: data.draft, resourceIds: draftResource ? [draftResource] : data.resources.map((r) => r.id).slice(0, 1), extendedProps: { kind: "draft", tip: `${pad(draftAt.getHours())}:${pad(draftAt.getMinutes())}–${pad(end.getHours())}:${pad(end.getMinutes())}` } })
}

// `at` — точка клика ({x, y} во вьюпорте); `resource` — хост колонки в «По хостам».
function openSlot(date, at, resource) {
  if (!dialog) return
  draftAt = date
  draftResource = resource
  if (startInput) startInput.value = localInput(date)
  const title = dialog.querySelector("[data-slot-title]")
  if (title) title.textContent = slotTitle(date)
  dialog.querySelectorAll(".error,.slot-prompt").forEach((node) => node.remove())
  // Поповер у слота (слева от него, если справа не помещается); без якоря — по центру сверху.
  // Поповер у точки клика: справа от неё, если помещается, иначе слева; без точки — по центру сверху.
  if (at) {
    const width = 300
    const left = at.x + 16 + width < window.innerWidth ? at.x + 16 : Math.max(8, at.x - width - 16)
    dialog.style.left = `${left + window.scrollX}px`
    dialog.style.top = `${Math.max(8, at.y + window.scrollY - 24)}px`
    dialog.classList.add("anchored")
  } else {
    dialog.style.left = ""
    dialog.style.top = ""
    dialog.classList.remove("anchored")
  }
  if (!dialog.open) dialog.show()
  planSelect?.focus()
  drawDraft()
}
function closeSlot() {
  dialog?.close()
  draftAt = undefined
  calendar?.removeEventById("draft")
}
for (const link of dialog?.querySelectorAll(".slot-close") ?? []) {
  link.addEventListener("click", (event) => {
    event.preventDefault()
    closeSlot()
  })
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && dialog?.open) closeSlot()
})
planSelect?.addEventListener("change", () => {
  const hosts = dialog.querySelector("[data-slot-hosts]")
  if (hosts) hosts.textContent = planSelect.selectedOptions[0]?.dataset.hosts ?? "—"
  drawDraft()
})
// «+» в шапке открывает поповер без JS ссылкой ?slot=1; с JS — на ближайший час.
document.querySelector(".slot-open")?.addEventListener("click", (event) => {
  event.preventDefault()
  openSlot(new Date(Math.ceil(Date.now() / 3600000) * 3600000))
})
// Сервер отдаёт событие на каждый хост; прогон на два хоста — одно событие с двумя resourceIds:
// в «По хостам» оно стоит в строке каждого хоста, в «Неделе» и «Дне» — один раз.
// Короткий прогон (15–40 мин) на сетке — не тоньше строки текста: конец для раскладки тянем до MIN_MINUTES.
// Тогда соседние по времени прогоны календарь ставит рядом колонками, а не друг на друга. Настоящее время — в подсказке.
const MIN_MINUTES = 30
const displayEnd = (start, end) => {
  const min = new Date(new Date(start.replace(" ", "T")).getTime() + MIN_MINUTES * 60000)
  return new Date(end.replace(" ", "T")) < min ? localEvent(min) : end
}
function eventsOf(events) {
  const byKey = new Map()
  for (const e of events) {
    const key = [e.kind, e.href ?? "", e.title, e.start, e.end, e.status ?? "", e.conflict ?? ""].join("\n")
    const same = byKey.get(key)
    if (same) {
      same.resourceIds.push(e.resourceId)
      continue
    }
    byKey.set(key, {
      start: e.start,
      end: e.kind === "window" ? e.end : displayEnd(e.start, e.end),
      title: e.title,
      resourceIds: [e.resourceId],
      display: e.kind === "window" ? "background" : "auto",
      extendedProps: e,
    })
  }
  return [...byKey.values()]
}
if (data && root && window.EventCalendar) {
  const classesOf = (e) => {
    const p = e.extendedProps
    const out = [`ev-${p.kind}`]
    if (p.kind === "run") out.push(`ev-${p.status}`)
    if (p.conflict) out.push("ev-conflict")
    return out
  }
  calendar = window.EventCalendar.create(root, {
    view: data.view,
    date: data.date,
    locale: data.locale,
    firstDay: 1,
    allDaySlot: false,
    nowIndicator: true,
    height: "auto",
    // Часы сетки — по событиям недели (сервер, slotRangeOf): пустая ночь не занимает пол экрана.
    slotMinTime: data.slotMinTime ?? "00:00",
    slotMaxTime: data.slotMaxTime ?? "24:00",
    scrollTime: data.slotMinTime ?? "00:00",
    headerToolbar: { start: "", center: "", end: "" },
    // «сб 12», без запятой Intl.
    dayHeaderFormat: (date) => `${date.toLocaleDateString(data.locale, { weekday: "short" }).replace(".", "")} ${date.getDate()}`,
    slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
    eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
    resources: data.resources,
    events: eventsOf(data.events),
    eventClassNames: ({ event }) => classesOf(event),
    // Одна строка: метка и иконка статуса (Lucide). Хост, статус и время — в подсказке и на странице прогона.
    eventContent: ({ event }) => {
      if (event.display === "background") return ""
      const p = event.extendedProps
      const label = document.createElement("strong")
      label.textContent = event.title
      if (!p.icon) return { domNodes: [label] }
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg")
      for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: "12", height: "12", fill: "none", stroke: "currentColor", "stroke-width": "2.5", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "ev-icon" })) icon.setAttribute(k, v)
      icon.innerHTML = p.icon
      label.prepend(icon)
      return { domNodes: [label] }
    },
    eventDidMount: ({ el, event }) => {
      const p = event.extendedProps
      const tip = p.tip
      if (tip) {
        el.title = tip
        el.setAttribute("aria-label", tip)
      }
    },
    eventClick: ({ event }) => {
      if (event.extendedProps.href) location.href = event.extendedProps.href
    },
    // Пустой слот: поповер «Новый прогон» у слота (время календаря — уже пояс клиента).
    dateClick: ({ date, jsEvent, resource }) => openSlot(date, jsEvent ? { x: jsEvent.clientX, y: jsEvent.clientY } : undefined, resource?.id),
  })
  // Пояс над колонкой времени: «MSK», где у пояса есть сокращение, иначе «GMT+3».
  const corner = root.querySelector(".ec-header .ec-sidebar")
  if (corner && data.tz) {
    const short = new Intl.DateTimeFormat(data.locale, { timeZone: data.tz, timeZoneName: "short" }).formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value
    corner.textContent = short ?? data.tz
  }
  document.querySelector(".shell > main, main")?.classList.add("has-calendar")
}
