import { Effect, Result } from "effect"
import { toggle } from "../run-options.js"
import type { ParsedLoadFolder } from "../folder.js"
import { endWith, warning } from "../output.js"
import { adviceLines, adviceOf } from "./index.js"

export const strictFlag = toggle("strict", "End with code 2 when there is advice, for CI")
/** Prints the advice on the scenario; true when there is any. */
export const printAdvice = Effect.fnUntraced(function* (folder: ParsedLoadFolder, strict: boolean) {
  const { openapi } = folder
  if (openapi !== undefined) {
    const read = openapi.read()
    if (Result.isFailure(read))
      console.log(
        `warnings: ${warning("openapi_unread", `the scenario is not compared with its description: ${read.failure}`)}`,
      )
    else if (openapi.source === undefined)
      console.log(
        `warnings: the scenario is not compared with ${openapi.path}: several sourceDescriptions, so say which one it describes, openapi.source in README.md`,
      )
  }
  const advice = adviceOf(folder)
  for (const line of adviceLines(advice)) console.log(line)
  for (const { code, message, place } of advice) warning(code, message, place)
  if (strict && advice.length > 0) yield* endWith({ reason: "usage" })
  return advice.length > 0
})
