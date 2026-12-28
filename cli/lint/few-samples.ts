import { describeSample, sampleWarningsForFolder } from "../samples.js"
import type { Rule } from "./rule.js"

/** Профиль даёт слишком мало ответов для своего процентиля. */
export const fewSamples: Rule = (folder) =>
  sampleWarningsForFolder(folder).map((warning) => ({ place: warning.scope, message: describeSample(warning) }))
