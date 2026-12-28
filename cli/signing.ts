/** Цена подписи: RSA стоит около миллисекунды процессора, и при токене на итерацию генератор меряет сам себя. */
import { receiversOf, type LoadPlan } from "../shared/load-plan.js"
import { oauthShared } from "../shared/program/http-settings.js"
import { stepsOf } from "../shared/requirements.js"
import { allNodes, nodeId } from "../shared/workflow-nodes.js"

/** Больше стольких подписей RSA в секунду на прогон — предупреждение. */
const RSA_SIGNATURES = 200

export function signingWarnings(plans: ReadonlyArray<LoadPlan>): string[] {
  const rates = plans.map((plan) => {
    let signatures = 0
    for (const workflow of plan.workflows) {
      if (workflow.arrivals.kind !== "open") continue
      // Одинаковые блоки итерация делит: токен у них один.
      const tokens = new Set(
        stepsOf([workflow]).flatMap(({ http }) =>
          http?.auth?.type === "jwt" && /^[RP]S/u.test(http.auth.alg) && http.auth.reuse !== "expiry"
            ? [JSON.stringify(http.auth)]
            : [],
        ),
      )
      const peak = Math.max(
        0,
        ...workflow.phases.flatMap(({ startRateMilli, rateMilli }) => [startRateMilli, rateMilli]),
      )
      signatures += (tokens.size * peak * (workflow.room?.size ?? 1)) / 1000
    }
    return signatures
  })
  const literalKey = plans.some(({ workflows }) => /\$fn\.hmac\(\s*'[^']*'\s*,\s*'/u.test(JSON.stringify(workflows)))
  const worst = Math.max(0, ...rates)
  const shared = Math.max(
    0,
    ...plans.map(
      (plan) =>
        new Set(
          stepsOf(plan.workflows).flatMap(({ http }) =>
            http?.auth?.type === "oauth2" && oauthShared(http.auth) ? [JSON.stringify(http.auth)] : [],
          ),
        ).size,
    ),
  )
  return [
    ...(shared > 0
      ? [
          `auth oauth2 with \`share: run\` takes one token per load thread: up to ${8 * shared} token requests at the start on an 8-core machine, and as many at every refresh`,
        ]
      : []),
    ...(literalKey
      ? ["$fn.hmac has its key written in LOAD/: declare a secret input (`kind: secret`) and pass $inputs.<name>"]
      : []),
    ...(worst > RSA_SIGNATURES
      ? [
          `auth signs up to ${Math.round(worst)} RSA tokens a second, about a millisecond of CPU each: write \`reuse: expiry\`, or sign with ES256`,
        ]
      : []),
  ]
}

/** Временный токен AWS живёт от четверти часа до нескольких часов, и нового движок не берёт. */
export function sessionTokenWarnings(plans: ReadonlyArray<LoadPlan>): string[] {
  const seconds = Math.max(
    0,
    ...plans.flatMap(({ workflows }) =>
      workflows.flatMap(({ phases }) => phases.map((phase) => phase.startsAfterSeconds + phase.durationSeconds)),
    ),
  )
  const used = plans.some((plan) => receiversOf(plan).some(({ otlp }) => otlp.auth?.sessionToken !== undefined))
  return used && seconds > 3600
    ? [
        `telemetry signs with an AWS session token, and the run is ${Math.round(seconds / 60)} minutes long: the token is not renewed, and once it expires the export stops; give one that outlives the run`,
      ]
    : []
}

/** Один ключ на всех даёт всем один и тот же код, а серверы принимают его один раз. */
export function codeWarnings(plans: ReadonlyArray<LoadPlan>): string[] {
  const shared = plans.flatMap(({ workflows }) =>
    workflows.flatMap(({ id, program }) =>
      [program.inputs, ...Object.values(program.program?.workflows ?? {}).map(({ inputs }) => inputs)].flatMap(
        (inputs) =>
          Object.entries(inputs).flatMap(([name, input]) => {
            if (input.kind !== "totp" || input.counter !== undefined) return []
            const key = /^\$inputs\.([^#]+)/u.exec(input.secret)?.[1]
            return key !== undefined && inputs[key]?.kind === "secret" ? [`${id}.${name}`] : []
          }),
      ),
    ),
  )
  return [...new Set(shared)].map(
    (input) =>
      `${input} makes one code for every user, and many servers accept a code once: give each user a key of its own in a row (\`secretData\`)`,
  )
}

/** Условие на ход прогона делает нагрузку разной на разных ступенях: их уже не сравнить. */
export function progressWarnings(plans: ReadonlyArray<LoadPlan>): string[] {
  const moving = plans.flatMap((plan) =>
    plan.workflows.flatMap((workflow) =>
      Object.values(workflow.program.program?.workflows ?? {}).flatMap(({ steps }) =>
        allNodes(steps)
          .filter(({ controls }) =>
            /\$run\.(?:progress|elapsed_ms|stage)/u.test(
              JSON.stringify([controls.when, controls.repetition.kind === "while" ? controls.repetition : undefined]),
            ),
          )
          .map((node) => `${workflow.id}.${nodeId(node)}`),
      ),
    ),
  )
  return [...new Set(moving)].map(
    (step) =>
      `${step} depends on the progress or stage of the run: its stages carry different load and cannot be compared`,
  )
}
