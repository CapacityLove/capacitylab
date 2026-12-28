/**
 * Run tags: free names a cloud run carries so a series can be listed later (`release`, `v1.4.2`,
 * `branch=main`). The service checks the same rule; checking here refuses a typo before a run.
 */
import { Result } from "effect"

import { MAX_TAGS, TAG_PATTERN } from "../shared/run-limits.js"

export { MAX_TAGS, TAG_PATTERN } from "../shared/run-limits.js"

/** The tags without repeats, in order, or why they are refused. */
export function parseTags(values: readonly string[]): Result.Result<readonly string[], string> {
  const bad = values.find((value) => !TAG_PATTERN.test(value))
  if (bad !== undefined)
    return Result.fail(`Tag "${bad}": up to 64 letters, digits and . _ : = / + -, starting with a letter or digit`)
  const tags = [...new Set(values)]
  if (tags.length > MAX_TAGS) return Result.fail(`At most ${MAX_TAGS} different tags`)
  return Result.succeed(tags)
}
