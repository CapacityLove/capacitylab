// Удобство отчёта (report.view-options): время от начала, местное или UTC, сортировка таблиц, поиск шага. Файл
// `--report` встраивает этот текст в себя, кабинет подключает адресом. Без скрипта панель скрыта, отчёт — целиком.
{
  const tools = document.querySelector(".report-tools")
  const names = [...document.querySelectorAll("#report-steps option")].map((option) => option.value)
  const two = (value) => String(value).padStart(2, "0")

  const clock = tools?.querySelector("select")
  const started = Number(clock?.dataset.started)
  const marks = [...document.querySelectorAll("[data-at]")].map((node) => ({ node, own: node.textContent }))
  clock?.addEventListener("change", () => {
    for (const { node, own } of marks) {
      const at = new Date(started + Number(node.dataset.at) * 1000)
      node.textContent =
        clock.value === "utc"
          ? at.toISOString().slice(11, 19)
          : clock.value === "local"
            ? `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
            : own
    }
  })

  // «1.2 s» больше «900 ms»: единица — часть числа.
  const units = { ms: 1, s: 1000, min: 60000, m: 60000, h: 3600000 }
  const keyOf = (row, column) => {
    const text = row.cells[column]?.textContent.trim() ?? ""
    const found = /^[<>≤≥~+]?\s*(-?\d+(?:\.\d+)?)\s*(ms|s|min|m|h)?(?![\w:])/.exec(text)
    return found ? Number(found[1]) * (units[found[2]] ?? 1) : text
  }
  const compare = (a, b) => {
    if (typeof a === "number" && typeof b === "number") return a - b
    if (typeof a !== typeof b) return typeof a === "number" ? -1 : 1
    return a.localeCompare(b)
  }
  const sort = (head) => {
    const table = head.closest("table")
    const up = head.dataset.sort !== "up"
    for (const other of table.querySelectorAll("th[data-sort]")) {
      other.dataset.sort = ""
      other.removeAttribute("aria-sort")
    }
    head.dataset.sort = up ? "up" : "down"
    head.setAttribute("aria-sort", up ? "ascending" : "descending")
    const body = table.tBodies[0]
    // Строка из одной ячейки поясняет строку над собой и ходит с ней.
    const groups = []
    for (const row of body.rows) row.cells.length === 1 && groups.length > 0 ? groups.at(-1).push(row) : groups.push([row])
    groups.sort(([a], [b]) => (up ? 1 : -1) * compare(keyOf(a, head.cellIndex), keyOf(b, head.cellIndex)))
    body.append(...groups.flat())
  }
  for (const head of document.querySelectorAll("main table thead th")) {
    if ((head.closest("table").tBodies[0]?.rows.length ?? 0) < 2) continue
    head.dataset.sort = ""
    head.tabIndex = 0
    head.addEventListener("click", () => sort(head))
    head.addEventListener("keydown", (event) => {
      if (event.key === "Enter") sort(head)
    })
  }

  const search = tools?.querySelector("input")
  const said = tools?.querySelector("[data-hidden]")
  const known = new Set(names)
  const rows = [...document.querySelectorAll("main tbody tr")].flatMap((node) => {
    const name = [...node.querySelectorAll("td, td *")]
      .map((part) => part.textContent.trim().replace(/^step /, ""))
      .find((text) => known.has(text))
    return name === undefined ? [] : [{ node, name }]
  })
  for (const node of document.querySelectorAll("[data-step]")) rows.push({ node, name: node.dataset.step })
  search?.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase()
    for (const { node, name } of rows) node.hidden = !name.toLowerCase().includes(query)
    const hidden = names.filter((name) => !name.toLowerCase().includes(query)).length
    said.textContent = hidden === 0 ? "" : `Hidden by the search “${search.value.trim()}”: ${hidden} of ${names.length} steps.`
  })

  if (tools) tools.hidden = false
}
