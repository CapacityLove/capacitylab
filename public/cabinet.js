// Кабинет в браузере (cabinet-layout, «Каркас страницы»): конец сессии на открытой странице, панель, формы на месте.

// Ответ на выдачу ключа (POST /account/claim): адрес выдачи не остаётся в истории, обновление ведёт на Планы.
const replaceUrl = document.querySelector("[data-replace-url]")?.dataset.replaceUrl
if (replaceUrl) history.replaceState(null, "", replaceUrl)

// Пояс клиента (schedule-timeline): если cookie `tz` нет, ставим пояс браузера; настройки пишут ту же cookie.
if (!/(?:^|;\s*)tz=/.test(document.cookie)) document.cookie = `tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}; path=/account; max-age=31536000; samesite=lax; secure`

// Сессия кончилась на открытой странице: перезагрузка ведёт на вход — не чаще раза в минуту.
function sessionEnded() {
  const last = Number(sessionStorage.getItem("session-ended") ?? 0)
  if (Date.now() - last < 60000) return
  sessionStorage.setItem("session-ended", String(Date.now()))
  location.reload()
}
document.addEventListener("datastar-fetch", (event) => {
  if (event.detail?.type === "error" && event.detail?.argsRaw?.status === "401") sessionEnded()
})

document.addEventListener("click", async (event) => {
  const toggle = event.target.closest?.("[data-nav-toggle]")
  if (toggle) {
    const side = toggle.closest(".side")
    const closed = side.classList.toggle("closed")
    toggle.setAttribute("aria-expanded", closed ? "false" : "true")
    document.cookie = `nav=${closed ? "closed" : "open"}; path=/account; max-age=31536000; samesite=lax; secure`
    return
  }
  const close = event.target.closest?.("[data-close-details]")
  if (close) {
    const details = close.closest("details")
    if (details) details.open = false
    return
  }
  const copy = event.target.closest?.("[data-copy]")
  if (copy) {
    await navigator.clipboard.writeText(copy.dataset.copy).catch(() => null)
    return
  }
  if (event.target.closest?.("[data-reveal]")) {
    const view = document.querySelector("[data-secret-view]")
    if (view) view.textContent = view.textContent === view.dataset.full ? view.dataset.masked : view.dataset.full
    return
  }
  const closeDialog = event.target.closest?.("[data-close]")
  if (closeDialog) {
    closeDialog.closest("dialog")?.close()
    return
  }
})

// Без JS кнопка сравнения отправляет форму как есть; со скриптом она ждёт ровно два прогона.
for (const button of document.querySelectorAll("[data-compare-button]")) button.disabled = true

// Поиск: ровно два выбранных прогона — «Сравнить R9 и R7» (позднее первым), один — подсказка.
document.addEventListener("change", (event) => {
  const form = event.target.closest?.("[data-compare]")
  if (!form) return
  const picked = [...form.querySelectorAll("input[name=run]:checked")].sort((a, b) => Number(b.dataset.created) - Number(a.dataset.created))
  // Кнопка и подсказка — в шапке страницы, вне формы (атрибут form).
  const button = document.querySelector(`[data-compare-button][form="${form.id}"]`)
  const word = button.querySelector("[data-compare-word]")
  button.dataset.word ??= word.textContent
  button.disabled = picked.length !== 2
  word.textContent = picked.length === 2 ? `${button.dataset.word} ${picked[0].dataset.label} ${button.dataset.and} ${picked[1].dataset.label}` : button.dataset.word
  document.querySelector("[data-compare-hint]").hidden = picked.length !== 1
})

// Столбцы таблицы операций — cookie `cols`; все столбцы уже в разметке, лишние скрыты классом `hide-<столбец>`.
document.addEventListener("change", (event) => {
  const form = event.target.closest?.("[data-columns] form")
  if (!form) return
  const boxes = [...form.querySelectorAll("input[name=col]")]
  const table = form.closest("section")?.querySelector("[data-op-table]")
  for (const box of boxes) table?.classList.toggle(`hide-${box.value}`, !box.checked)
  const cols = boxes.filter((box) => box.checked).map((box) => box.value).join(",")
  document.cookie = `cols=${cols}; path=/account; max-age=31536000; samesite=lax; secure`
})

// Вид на месте (view-inplace): ссылка с `data-param` ставит параметр адреса через replaceState; блоки
// `data-variant="k=v …"` (нагрузка по плану, имена строк) показываются по совпадению, графики перерисовывает
// public/charts.js по событию `cabinet:view`. Без JS — ссылка.
function applyView() {
  const params = new URLSearchParams(location.search)
  const defaults = {}
  for (const link of document.querySelectorAll("a[data-param]")) defaults[link.dataset.param] = link.dataset.default
  const value = (name) => params.get(name) ?? defaults[name]
  for (const el of document.querySelectorAll("[data-variant]")) {
    const pairs = el.dataset.variant.split(" ").map((pair) => pair.split("="))
    // Параметр, которого на странице не переключить, не трогаем: остаётся вид сервера.
    if (pairs.some(([name]) => !(name in defaults))) continue
    el.hidden = !pairs.every(([name, v]) => value(name) === v)
  }
  for (const link of document.querySelectorAll("a[data-param]")) {
    const next = new URLSearchParams(params)
    if (link.dataset.value === link.dataset.default) next.delete(link.dataset.param)
    else next.set(link.dataset.param, link.dataset.value)
    const query = next.toString()
    link.href = location.pathname + (query ? `?${query}` : "")
    if (value(link.dataset.param) === link.dataset.value) link.setAttribute("aria-current", "true")
    else link.removeAttribute("aria-current")
  }
}
// Столбцы из cookie `cols` (поток хода рисует тело по cookie своего запроса — она могла смениться с тех пор).
function applyColumns() {
  const cookie = /(?:^|;\s*)cols=([^;]*)/.exec(document.cookie)
  if (!cookie) return
  const picked = cookie[1].split(",").filter(Boolean)
  for (const form of document.querySelectorAll("[data-columns] form")) {
    const boxes = [...form.querySelectorAll("input[name=col]")]
    const all = !boxes.some((box) => picked.includes(box.value))
    const table = form.closest("section")?.querySelector("[data-op-table]")
    for (const box of boxes) {
      box.checked = all || picked.includes(box.value)
      table?.classList.toggle(`hide-${box.value}`, !box.checked)
    }
  }
}
// Поток хода (`/live`) открыт с адресом на момент загрузки: после его патчей снова выбираем вид из адреса.
let viewFrame = 0
new MutationObserver(() => {
  if (viewFrame) return
  viewFrame = requestAnimationFrame(() => {
    viewFrame = 0
    applyView()
    applyColumns()
  })
}).observe(document.body, { childList: true, subtree: true })

document.addEventListener("click", (event) => {
  const link = event.target.closest?.("a[data-param]")
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  // Отрезок и ряды графиков лежат после `#`: вид их не сбрасывает.
  history.replaceState(history.state, "", link.href + location.hash)
  applyView()
  // Графики (public/charts.js) перерисовывают вид из адреса по своим данным.
  document.dispatchEvent(new Event("cabinet:view"))
  const menu = link.closest("details.view-menu")
  if (menu) menu.open = false
})

// Отзыв ключа и другие опасные формы: подтверждение до отправки.
document.addEventListener("submit", (event) => {
  const confirmed = event.target.closest?.("[data-confirm]")
  if (confirmed && !confirm(confirmed.dataset.confirm)) event.preventDefault()
})

// Формы с data-autosubmit (выбор прогонов сравнения) уходят сразу при смене значения.
document.addEventListener("change", (event) => {
  const form = event.target.closest?.("form[data-autosubmit]")
  if (form) form.requestSubmit()
})

// «Недавние» в панели: подгрузка следующих чанков при прокрутке к низу (и сразу, если экран выше первого чанка).
const recentList = document.querySelector("[data-recent-list]")
if (recentList) {
  let loading = false
  let next = recentList.dataset.recentNext || ""
  const sentinel = recentList.querySelector("[data-recent-sentinel]")
  const loadMore = async () => {
    if (loading || !next || !sentinel) return
    loading = true
    try {
      const res = await fetch(`/account/recent?before=${encodeURIComponent(next)}`, { credentials: "same-origin" })
      if (res.status === 401) return sessionEnded()
      if (!res.ok) return
      const markup = await res.text()
      if (markup) {
        const tpl = document.createElement("template")
        tpl.innerHTML = markup
        for (const a of tpl.content.querySelectorAll("a.nav-item")) if (a.pathname === location.pathname) a.setAttribute("aria-current", "page")
        sentinel.before(tpl.content)
      }
      next = res.headers.get("x-next-cursor") || ""
      recentList.dataset.recentNext = next
      if (!next) {
        observer.disconnect()
        sentinel.remove()
      }
    } finally {
      loading = false
    }
    if (next && sentinel.isConnected && recentList.clientHeight > 0 && sentinel.getBoundingClientRect().top <= recentList.getBoundingClientRect().bottom + 160) {
      void loadMore()
    }
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore()
    },
    { root: recentList, rootMargin: "160px 0px" },
  )
  if (sentinel && next) observer.observe(sentinel)
}

// Действия на месте (data-inplace="<id> …"): форма уходит fetch-ем на тот же адрес, из ответной страницы
// заменяются только куски с этими id. Пока ждём — кнопка выключена со спиннером; без JS форма работает как раньше.
const LOADER = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="spin" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>'
document.addEventListener("submit", async (event) => {
  const form = event.target
  if (event.defaultPrevented || !(form instanceof HTMLFormElement) || !form.dataset.inplace) return
  event.preventDefault()
  const ids = form.dataset.inplace.split(/\s+/)
  const button = event.submitter ?? form.querySelector("button")
  const before = button?.innerHTML
  if (button) {
    button.disabled = true
    button.setAttribute("aria-busy", "true")
    const icon = button.querySelector("svg")
    if (icon) icon.outerHTML = LOADER
    else button.insertAdjacentHTML("afterbegin", LOADER)
  }
  form.querySelector(".inplace-error")?.remove()
  const restore = () => {
    if (!button || !button.isConnected) return
    button.disabled = false
    button.removeAttribute("aria-busy")
    button.innerHTML = before
  }
  try {
    const res = await fetch(form.action, { method: "POST", body: new FormData(form), credentials: "same-origin" })
    const text = await res.text()
    const doc = new DOMParser().parseFromString(text, "text/html")
    const fresh = ids.map((id) => [document.getElementById(id), doc.getElementById(id)])
    // Ответ не та страница (вход истёк, отказ): показываем его целиком. Форму не пересылаем — POST уже ушёл.
    if (!res.ok || !fresh.some(([, next]) => next)) {
      if (res.redirected) history.pushState(null, "", res.url)
      document.open()
      document.write(text)
      document.close()
      return
    }
    for (const [old, next] of fresh) {
      if (!old || !next) continue
      // Открытый поповер (ссылка на прогон) остаётся открытым.
      // `data-reset` (форма выпуска ключа) после действия закрывается.
      for (const details of old.querySelectorAll("details[open]:not([data-reset])")) {
        const same = details.className && next.querySelector(`details.${details.className.trim().split(/\s+/).join(".")}`)
        if (same) same.open = true
      }
      old.replaceWith(next)
    }
  } catch {
    restore()
    const error = document.createElement("span")
    error.className = "inplace-error"
    error.setAttribute("role", "alert")
    error.textContent = document.documentElement.lang === "ru" ? "Не вышло" : "Failed"
    form.append(error)
  }
})
