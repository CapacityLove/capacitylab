/** Выражения чужих форматов, которые сводятся к одному месту ответа. */
import { pointerOf } from "./js.js"

/** `$.items[0]['a b']` → `/items/0/a b`; фильтры, срезы и `..` — undefined. */
export function pointerOfJsonPath(path: string): string | undefined {
  const text = path.trim().replace(/^\$/u, "")
  if (text === "") return ""
  const names: string[] = []
  const rest = (/^[.[]/u.test(text) ? text : `.${text}`).replace(
    /\.([\p{L}_$][\p{L}\p{N}_$-]*|\d+)|\[(\d+)\]|\['((?:[^'\\]|\\.)*)'\]|\["((?:[^"\\]|\\.)*)"\]/guy,
    (_found, name?: string, index?: string, single?: string, double?: string) => {
      names.push(name ?? index ?? (single ?? double)!.replace(/\\(.)/gu, "$1"))
      return ""
    },
  )
  return rest === "" ? pointerOf(names) : undefined
}

/** `input[name="csrf"]` с атрибутом → XPath, который уже понимает сценарий; прочие селекторы — undefined. */
export function xpathOfCss(selector: string, attribute: string | undefined): string | undefined {
  const match = /^([a-z][\w-]*)?(?:\[([\w-]+)\s*=\s*(?:"([^"']*)"|'([^"']*)'|([\w-]+))\]|#([\w-]+))$/iu.exec(
    selector.trim(),
  )
  if (match === null || attribute === undefined || !/^[\w-]+$/u.test(attribute)) return undefined
  const [, tag, name = "id", double, single, bare, id] = match
  return tag === undefined ? undefined : `//${tag}[@${name}='${double ?? single ?? bare ?? id}']/@${attribute}`
}
