// Подсказка при опечатке: одно правило на команды, флаги, имена шагов, профилей и workflow.
const EDITS_MAX = 2
const PREFIX_MIN = 3
const SUGGESTIONS_MAX = 3

/** Расстояние правки двух имён. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++)
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)))
    row = next
  }
  return row[b.length]!
}

function sharedPrefix(a: string, b: string): number {
  let length = 0
  while (length < a.length && a[length] === b[length]) length++
  return length
}

/** Похожие имена, ближайшие первыми: до двух правок или общее начало от трёх букв. */
export function nearestNames(name: string, known: ReadonlyArray<string>): string[] {
  const written = name.toLowerCase()
  return [...new Set(known)]
    .map((candidate) => {
      const lower = candidate.toLowerCase()
      return { candidate, edits: distance(written, lower), prefix: sharedPrefix(written, lower) }
    })
    .filter(({ edits, prefix }) => edits <= EDITS_MAX || prefix >= PREFIX_MIN)
    .toSorted((a, b) => a.edits - b.edits || b.prefix - a.prefix)
    .slice(0, SUGGESTIONS_MAX)
    .map(({ candidate }) => candidate)
}

/** Хвост сообщения об опечатке; похожих имён нет — пусто. */
export function didYouMean(name: string, known: ReadonlyArray<string>): string {
  const names = nearestNames(name, known)
  return names.length === 0 ? "" : `: did you mean ${names.join(", ")}?`
}

export const nearestName = (name: string, known: ReadonlyArray<string>): string | undefined =>
  nearestNames(name, known)[0]
