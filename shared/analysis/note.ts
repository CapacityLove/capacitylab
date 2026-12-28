// Имя, заметка и отметки прогона: пределы и показ. Заметку пишет клиент, поэтому в HTML она вся экранирована, а
// Markdown — только малая часть: заголовки, списки, ссылки https и код; картинок и чужого HTML нет.

export const RUN_NAME_MAX = 80
export const RUN_NOTE_MAX = 2_000
export const MARK_TEXT_MAX = 120
export const RUN_MARKS_MAX = 50

export type RunMark = { readonly at_ms: number; readonly text: string }

export const escapeHtml = (value: unknown): string => String(value).replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`)

/** `code` или `[текст](https://…)`; остальное — текст. */
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s()<>"']+)\)/gu

function inlineHtml(line: string): string {
  let out = ""
  let last = 0
  for (const match of line.matchAll(INLINE)) {
    const [whole, code, label, href] = match
    out += escapeHtml(line.slice(last, match.index))
    out +=
      code !== undefined
        ? `<code>${escapeHtml(code)}</code>`
        : `<a href="${escapeHtml(href)}" rel="nofollow noopener noreferrer">${escapeHtml(label)}</a>`
    last = match.index + whole.length
  }
  return out + escapeHtml(line.slice(last))
}

type Block = { kind: "p" | "ul" | "ol" | "pre"; lines: string[] } | { kind: "h"; level: number; line: string }

function blocksOf(note: string): Block[] {
  const blocks: Block[] = []
  let open: Extract<Block, { lines: string[] }> | undefined
  const add = (kind: "p" | "ul" | "ol", line: string) => {
    if (open?.kind !== kind) {
      open = { kind, lines: [] }
      blocks.push(open)
    }
    open.lines.push(line)
  }
  for (const line of note.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      if (open?.kind === "pre") open = undefined
      else {
        open = { kind: "pre", lines: [] }
        blocks.push(open)
      }
      continue
    }
    if (open?.kind === "pre") {
      open.lines.push(line)
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line)
    const bullet = /^\s*[-*]\s+(.+)$/u.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.+)$/u.exec(line)
    if (heading !== null) {
      blocks.push({ kind: "h", level: heading[1]!.length, line: heading[2]! })
      open = undefined
    } else if (bullet !== null) add("ul", bullet[1]!)
    else if (numbered !== null) add("ol", numbered[1]!)
    else if (line.trim() === "") open = undefined
    else add("p", line)
  }
  return blocks
}

/** Заметка в HTML: заголовки начинаются с h3, под заголовком раздела. */
export const noteHtml = (note: string): string =>
  blocksOf(note)
    .map((block) => {
      if (block.kind === "h") {
        const tag = `h${Math.min(6, block.level + 2)}`
        return `<${tag}>${inlineHtml(block.line)}</${tag}>`
      }
      if (block.kind === "pre") return `<pre>${escapeHtml(block.lines.join("\n"))}</pre>`
      if (block.kind === "p") return `<p>${block.lines.map(inlineHtml).join("<br>")}</p>`
      return `<${block.kind}>${block.lines.map((line) => `<li>${inlineHtml(line)}</li>`).join("")}</${block.kind}>`
    })
    .join("\n")

/** Текст внутри чужого Markdown: ни HTML, ни картинок, ни ссылок. */
const plainMarkdown = (text: string): string =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/\[/gu, "\\[")

function inlineMarkdown(line: string): string {
  let out = ""
  let last = 0
  for (const match of line.matchAll(INLINE)) {
    const [whole, code, label, href] = match
    // `![текст](…)` — картинка: восклицательный знак перед ссылкой экранируется.
    const before = plainMarkdown(line.slice(last, match.index))
    out += code === undefined ? before.replace(/!$/u, "\\!") : before
    out += code === undefined ? `[${plainMarkdown(label!)}](${href})` : whole
    last = match.index + whole.length
  }
  return out + plainMarkdown(line.slice(last))
}

/** Заметка в отчёте Markdown: та же разметка, что в HTML; прочее — текст. */
export const noteMarkdown = (note: string): string =>
  blocksOf(note)
    .map((block) => {
      if (block.kind === "h") return `#### ${inlineMarkdown(block.line)}`
      if (block.kind === "pre") return ["```", ...block.lines, "```"].join("\n")
      if (block.kind === "p") return block.lines.map(inlineMarkdown).join("  \n")
      return block.lines
        .map((line, i) => `${block.kind === "ol" ? `${i + 1}.` : "-"} ${inlineMarkdown(line)}`)
        .join("\n")
    })
    .join("\n\n")

/** Заметка и отметки прогона, блоком страницы; нет ни того ни другого — пусто. */
export const notesHtml = ({
  note,
  marks = [],
}: {
  readonly note?: string | null
  readonly marks?: ReadonlyArray<RunMark>
}): string =>
  `${note ? `<div class="run-note">${noteHtml(note)}</div>` : ""}${
    marks.length === 0
      ? ""
      : `<ul class="run-marks">${marks.map((mark) => `<li><code>${markTime(mark.at_ms)}</code> ${escapeHtml(mark.text)}</li>`).join("")}</ul>`
  }`

/** Момент отметки от начала нагрузки: `+06:30`, с часами — `+1:06:30`. */
export function markTime(atMs: number): string {
  const seconds = Math.floor(atMs / 1000)
  const two = (value: number) => String(value).padStart(2, "0")
  const hours = Math.floor(seconds / 3600)
  const rest = `${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`
  return hours === 0 ? `+${rest}` : `+${hours}:${rest}`
}
