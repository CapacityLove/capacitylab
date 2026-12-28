/** Имена шагов, workflow, источников и таблиц: из исходника, в порядке появления, без повторов. */

const STEP_NAME_MAX = 60
const TITLE_MAX = 80

const CYRILLIC: Readonly<Record<string, string>> = Object.fromEntries(
  [..."абвгдеёжзийклмнопрстуфхцчшщъыьэюя"].map((letter, index) => [
    letter,
    "a b v g d e e zh z i y k l m n o p r s t u f h ts ch sh sch  y  e yu ya".split(" ")[index]!,
  ]),
)

/** Текст исходника → `[A-Za-z0-9_-]`, до 60 символов; пусто — запасное имя. */
export function cleanName(text: string, fallback: string, max = STEP_NAME_MAX): string {
  const latin = text
    // `listProducts` → `list_products`.
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .replace(/[а-яё]/gu, (letter) => CYRILLIC[letter] ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
  const name = latin
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/_{2,}/gu, "_")
    .slice(0, max)
    .replace(/^[_-]+|[_-]+$/gu, "")
  return name === "" ? fallback : name
}

/** Раздаёт имена: занятое получает `_2`, `_3` в порядке появления. */
export class Names {
  private readonly taken = new Set<string>()
  /** С какого номера искать: у записи тысячи одинаковых имён. */
  private readonly next = new Map<string, number>()
  constructor(private readonly max = STEP_NAME_MAX) {}
  claim(wanted: string): string {
    for (let index = this.next.get(wanted) ?? 1; ; index++) {
      const suffix = index === 1 ? "" : `_${index}`
      const name = `${wanted.slice(0, this.max - suffix.length)}${suffix}`
      if (this.taken.has(name)) continue
      this.taken.add(name)
      this.next.set(wanted, index + 1)
      return name
    }
  }
}

/** Показываемые имена: до 80 символов, без повторов, без управляющих символов. */
export class Titles {
  private readonly taken = new Set<string>()
  private readonly next = new Map<string, number>()
  claim(wanted: string): string {
    const text = wanted.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim() || "step"
    for (let index = this.next.get(text) ?? 1; ; index++) {
      const suffix = index === 1 ? "" : ` (${index})`
      const title = `${[...text]
        .slice(0, TITLE_MAX - suffix.length)
        .join("")
        .trim()}${suffix}`
      if (this.taken.has(title)) continue
      this.taken.add(title)
      this.next.set(text, index + 1)
      return title
    }
  }
}

/** Имя источника по хосту: `api.shop.example.com` → `api`, `www.shop.com` и `shop.com` → `shop`. */
export function sourceName(host: string): string {
  const bare = host.replace(/:\d+$/u, "").replace(/^\[|\]$/gu, "")
  if (/^[\d.:a-f]+$/iu.test(bare) && !/[g-z]/iu.test(bare))
    return bare === "" ? "target" : `host_${cleanName(bare, "ip")}`
  const labels = bare.split(".").filter((label) => label !== "www")
  return cleanName(labels[0] ?? "", "target", 40)
}

/** Имя окружения для `--env`: строчные буквы, цифры и дефис. */
export const environmentName = (name: string): string =>
  cleanName(name, "environment", 40)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
