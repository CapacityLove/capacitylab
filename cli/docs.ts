// `docs` (cli.docs): the guides of https://capacitylab.dev/docs of this very version, by section. The text is printed as
// it is written.
import { Result } from "effect"
import { didYouMean } from "../shared/analysis/suggest.js"

export const DOCS_URL = "https://capacitylab.dev/docs"
const FOUND_MAX = 20
const SNIPPET_CHARS = 160
/** Names that are not a guide and its section. */
const ALIASES: Readonly<Record<string, readonly [doc: string, section: string]>> = {
  "import-codes": ["import", "the-report"],
  "exit-codes": ["ci", "exit-codes"],
}

export type Section = Readonly<{
  doc: string
  /** The number when the heading has one, else its anchor. */
  section: string
  title: string
  url: string
  markdown: string
}>

/** The anchor of a heading as GitHub makes it: lower case, no punctuation but `-` and `_`, spaces to `-`. */
export const slugger = () => {
  const seen = new Map<string, number>()
  return (text: string) => {
    const base = text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/&[a-z]+;|&#\d+;/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s/g, "-")
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    return n ? `${base}-${n}` : base
  }
}

/** Every heading of a guide with the text under it, down to the next heading of its level or above. */
export function sectionsOf(doc: string, text: string): Section[] {
  const slug = slugger()
  const headings: Array<{ at: number; level: number; title: string; anchor: string }> = []
  let at = 0
  let fence: string | undefined
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1]
    if (mark !== undefined) fence = fence === undefined ? mark : mark.startsWith(fence) ? undefined : fence
    const heading = fence === undefined ? /^(#{1,6}) (.+)$/u.exec(line) : null
    if (heading !== null)
      headings.push({ at, level: heading[1]!.length, title: heading[2]!, anchor: slug(heading[2]!) })
    at += line.length + 1
  }
  return headings.map(({ at: from, level, title, anchor }, index) => {
    const next = headings.slice(index + 1).find((other) => other.level <= level)
    return {
      doc,
      section: /^(\d+(?:\.\d+)*)\.? /u.exec(title)?.[1] ?? anchor,
      title,
      url: `${DOCS_URL}/${doc}.md${level === 1 ? "" : `#${anchor}`}`,
      markdown: text.slice(from, next?.at ?? text.length),
    }
  })
}

/** `docs <guide> [section]`: a guide without a section is its whole text. */
export function findSection(
  texts: Readonly<Record<string, string>>,
  name: string,
  wanted?: string,
): Result.Result<Section, string> {
  const [doc, section] =
    wanted === undefined && Object.hasOwn(ALIASES, name)
      ? ALIASES[name]!
      : ([name.replace(/\.md$/u, ""), wanted] as const)
  if (!Object.hasOwn(texts, doc))
    return Result.fail(
      `No guide "${doc}"${didYouMean(doc, [...Object.keys(texts), ...Object.keys(ALIASES)])} (guides: ${Object.keys(texts).join(", ")})`,
    )
  const sections = sectionsOf(doc, texts[doc]!)
  if (section === undefined) return Result.succeed({ ...sections[0]!, markdown: texts[doc]! })
  const asked = section.toLowerCase().replace(/^#/u, "")
  const found = sections.find(
    (row) => row.section === asked || row.title.toLowerCase() === asked || row.url.endsWith(`#${asked}`),
  )
  return found === undefined
    ? Result.fail(
        `No section "${section}" in ${doc}${didYouMean(
          asked,
          sections.map((row) => row.section),
        )} (sections: ${sections
          .slice(1)
          .map((row) => row.section)
          .join(", ")})`,
      )
    : Result.succeed(found)
}

/** Sections that hold every word, the ones that name them in the heading first. */
export function searchDocs(texts: Readonly<Record<string, string>>, query: string) {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
  const count = (text: string) => words.filter((word) => text.toLowerCase().includes(word)).length
  return Object.entries(texts)
    .flatMap(([doc, text]) => {
      const sections = sectionsOf(doc, text)
      return sections.map((row) => {
        // The section's own text: a parent does not repeat what its subsections say.
        const inner = sections.find((other) => other !== row && row.markdown.indexOf(other.markdown) > 0)
        const own = inner === undefined ? row.markdown : row.markdown.slice(0, row.markdown.indexOf(inner.markdown))
        return { row, own }
      })
    })
    .filter(({ own }) => words.length > 0 && count(own) === words.length)
    .toSorted((a, b) => count(b.row.title) - count(a.row.title))
    .slice(0, FOUND_MAX)
    .map(({ row: { doc, section, title, url }, own }) => {
      const line = own.split("\n").find((text, index) => index > 0 && count(text) > 0) ?? ""
      return { doc, section, title, url, line: line.trim().slice(0, SNIPPET_CHARS) }
    })
}
