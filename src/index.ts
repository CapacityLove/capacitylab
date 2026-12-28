import { wakeAgentVms } from "./agent"
import { handle } from "./app"
import { compressedHtml } from "./compress"
import { flyEgressOf, flyPoolOf, flySweepOf, type WarmPool } from "./fly"
import { checkStaticEgress } from "./static-egress"
import { sweepMachines } from "./machine-sweep"
import { creditsOf } from "./credits"
import { reconcileCredits } from "./credits-reconcile"
import { warmPoolTick } from "./warm-pool"
import { hostProver } from "./proof"
import { hardLimitsOf } from "./rules"
import { purgeDeletedRuns } from "./run-delete"
import { settleOutcomes } from "./run-outcomes"
import { reconcile, releaseMachines } from "./runs"
import { purgeAccounts } from "./api/key-actions"
import { quiet } from "./sign-in/quiet"
import { sweepSignIn } from "./sign-in/users"
import { advancePrograms } from "./program"
import { launchDueSchedules } from "./schedules"
import { advanceSuites } from "./suites"
import { yandexWakerOf } from "./yandex"
import { launcherOf, warmEntriesOf, warmPoolOf, workerRuntime } from "./worker-runtime"
import { dbOf } from "./db"
import { collectServerMetrics } from "./server-metrics"
import { deliverWebhooks } from "./webhooks"
import { sweepLogins } from "./api/cli-login"
export { RunCoordinator } from "./coordinator"

/** Effect-зона запроса или тика cron: Fly и Yandex Cloud в одном runtime (src/worker-runtime.ts). */
const launcherFor = (env: Env, pool?: WarmPool) => {
  const runtime = workerRuntime(env, pool)
  return { runtime, launcher: launcherOf(env, runtime) }
}

export default {
  fetch: async (request, env, ctx) =>
    compressedHtml(
      request,
      await handle(
        request,
        env,
        { launcher: launcherFor(env, warmPoolOf(env)).launcher, credits: creditsOf(env) },
        Date.now(),
        undefined,
        (work) => ctx.waitUntil(work),
      ),
    ),

  async scheduled(_controller, env) {
    const { runtime, launcher } = launcherFor(env, warmPoolOf(env))
    // Шаги независимы: сбой одного (D1, сеть) не должен оставлять без работы остальные в этом тике.
    const step = async (event: string, work: () => Promise<number>) => {
      try {
        const count = await work()
        if (count > 0) console.log(JSON.stringify({ event, count }))
      } catch (error) {
        console.log(JSON.stringify({ event: `${event}_failed`, cause: String(error) }))
      }
    }
    await step("reconcile", () => reconcile(env, launcher, creditsOf(env), Date.now()))
    // Закрытые без подтверждения Fly: повтор уничтожения, затем возврат через модель (`ConfirmMachinesGone`).
    await step("machines_released", () => releaseMachines(env, launcher, creditsOf(env), Date.now()))
    // Машины, о которых сервис забыл: от списка Fly, а не от прогонов (src/machine-sweep.ts).
    await step("machines_swept", () => sweepMachines(env.DB, flySweepOf(runtime), Date.now()))
    // Постоянные адреса: то, что обещано клиентам, против того, что отвечает Fly (src/static-egress.ts).
    await step("static_egress_checked", () => checkStaticEgress(env, flyEgressOf(runtime), Date.now()))
    // Прогоны, удалённые клиентом, чьё стирание прервалось, и исходы закрытых прогонов для списка.
    await step("runs_purged", () => purgeDeletedRuns(env, dbOf(env.DB), Date.now()))
    await step("outcomes_settled", () => settleOutcomes(env, dbOf(env.DB)))
    // Удалённые аккаунты, чьи данные не удалились сразу (src/api/key-actions.ts).
    await step("accounts_purged", () => purgeAccounts(env, creditsOf(env), Date.now()))
    // Люди, просившие об удалении, и истёкшие сессии и коды (src/sign-in/users.ts).
    await step("sign_in_swept", () => quiet("sign_in_sweep", () => sweepSignIn(dbOf(env.DB), Date.now())))
    // Тёплый пул Fly: подготовка, чистка, пополнение (src/warm-pool.ts). Пустой пул без машин только сверяется с Fly.
    await step("warm_pool", async () => {
      const report = await warmPoolTick(env.DB, flyPoolOf(runtime), warmEntriesOf(env), Date.now())
      return report.created + report.removed + report.ready
    })
    // Задание ждёт в регионе агента, а машина спит (запуск не разбудил её): будим ещё раз.
    await step("agent_vms_woken", () => wakeAgentVms(env.DB, yandexWakerOf(runtime)))
    // Программы: закончившийся шаг передаёт частоту следующему (src/program.ts), тот запускается ниже.
    await step("programs_advanced", () => advancePrograms(env, creditsOf(env), Date.now()))
    // Наборы: исход прогона ставит следующий или отменяет остальные (src/suites.ts).
    await step("suites_finished", () => advanceSuites(env, creditsOf(env), Date.now()))
    // Отложенные прогоны, чьё время наступило: тот же путь, что POST /runs (src/schedules.ts).
    await step("cli_logins_swept", () => sweepLogins(dbOf(env.DB), Date.now()))
    // Кредиты: брошенные заявки (src/credits-reconcile.ts).
    await step("credits_reconciled", () => reconcileCredits(env.DB, creditsOf(env), Date.now()))
    // Извещения об исходах закрытых прогонов и повторы недоставленных (src/webhooks.ts).
    await step("webhooks_sent", () => deliverWebhooks(env, fetch, Date.now()))
    await step("schedules_launched", () =>
      launchDueSchedules(env, { launcher, credits: creditsOf(env) }, hostProver(), hardLimitsOf(env), Date.now()),
    )
    // Показатели серверов клиентов за время закрытых прогонов (src/server-metrics.ts). Последними: их скорость
    // выбирает чужой сервер, а запуски по расписанию его не ждут.
    await step("server_metrics_collected", () => collectServerMetrics(env, dbOf(env.DB), fetch, Date.now()))
  },
} satisfies ExportedHandler<Env>
