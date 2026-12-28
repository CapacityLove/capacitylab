// Пределы облачного прогона у ключа (shared/run-limits.ts): `check` не знает ключа и предупреждает
// по умолчаниям, а сервис отвергает прогон по пределам ключа до списания.
import { Result } from "effect"
import { formatBytes, RUN_LIMITS } from "../shared/run-limits.js"
import type { ParsedLoadFolder } from "./folder.js"
import { compileExecutionSpec, estimateTargets } from "./spec.js"

/** Как попросить поднять предел ключа: агент — сам через feedback, человек — письмом. */
const raise = (field: string) =>
  `ask to raise your key's ${field}: \`capacitylab-load feedback "raise ${field} to N: why"\`, or write to support@capacitylab.dev (\`capacitylab-load me\` shows the limits)`

/** Сколько займёт тело `POST /runs` с этой папкой (план одной smoke-итерации: данные — почти всё). */
export function cloudRequestBytes(folder: ParsedLoadFolder): number | undefined {
  // Адреса не влияют на размер заметно, а `check` работает без --target.
  const targets = estimateTargets(folder)
  const compiled = compileExecutionSpec(folder, { targets, smoke: true })
  if (Result.isFailure(compiled)) return undefined
  return new TextEncoder().encode(JSON.stringify({ spec: compiled.success.plan })).byteLength
}

/** Предупреждения `check`, когда облачный прогон выходит за пределы ключа по умолчанию. */
export function runLimitWarnings(folder: ParsedLoadFolder): string[] {
  const warnings: string[] = []
  const { workload } = folder
  const workflows = Object.keys(workload.mix).length + Object.keys(workload.background ?? {}).length
  if (workflows > RUN_LIMITS.workflows.default) {
    warnings.push(
      `a cloud run has ${workflows} workflows (the mix and background ones); a key allows ${RUN_LIMITS.workflows.default} by default and up to ${RUN_LIMITS.workflows.ceiling} when raised. Leave out the rarest workflows, or ${raise("max_workflows")}.`,
    )
  }
  const secrets = folder.secretNames.length
  if (secrets > RUN_LIMITS.secrets.default) {
    warnings.push(
      `the run uses ${secrets} secrets; a key allows ${RUN_LIMITS.secrets.default} by default and up to ${RUN_LIMITS.secrets.ceiling} when raised. To run it, ${raise("max_secrets")}.`,
    )
  }
  const bytes = cloudRequestBytes(folder)
  if (bytes !== undefined && bytes > RUN_LIMITS.requestBytes.ceiling) {
    warnings.push(
      `a cloud run sends ${formatBytes(bytes)}, above the ${formatBytes(RUN_LIMITS.requestBytes.ceiling)} that any key can send: shrink the data files (fewer rows or columns).`,
    )
  } else if (bytes !== undefined && bytes > RUN_LIMITS.requestBytes.default) {
    warnings.push(
      `a cloud run sends ${formatBytes(bytes)}; a key accepts ${formatBytes(RUN_LIMITS.requestBytes.default)} by default and up to ${formatBytes(RUN_LIMITS.requestBytes.ceiling)} when raised. Shrink the data files, or ${raise("max_request_bytes")}.`,
    )
  }
  return warnings
}
