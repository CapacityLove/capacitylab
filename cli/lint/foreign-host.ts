import { sameSite } from "../import/filter.js"
import type { Rule } from "./rule.js"

const hostOf = (url: string): string | undefined =>
  /^https?:\/\//iu.test(url) && URL.canParse(url) ? new URL(url).hostname : undefined

/** Источник с чужого домена: нагрузка пойдёт на сервер, который вам не принадлежит. */
export const foreignHost: Rule = ({ sourceNames, sourceUrls }) => {
  const [main, ...others] = sourceUrls.map(hostOf)
  if (main === undefined) return []
  return others.flatMap((host, index) =>
    host === undefined || sameSite(host, main)
      ? []
      : [
          {
            place: `sourceDescriptions.${sourceNames[index + 1]}`,
            message: `${host} is not of the domain of ${main}: a run would load someone else's server; remove its steps`,
          },
        ],
  )
}
