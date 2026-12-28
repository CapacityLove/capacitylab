// Подготовка и прощание пользователя (`flow.user-setup`): настройки, которые план несёт рядом с программами.
import { Schema } from "effect"

const whole = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
export const renewStatusesSchema = Schema.Array(whole(100, 599)).check(Schema.isMaxLength(8), Schema.isUnique())
export const USER_POOL_MAX = 10_000

export const userOptionsSchema = Schema.Struct({
  /** Срок одной подготовки или прощания. */
  timeoutSeconds: whole(1, 300),
  retryTimes: whole(0, 10),
  retryDelayMs: whole(0, 600_000),
  /** Ответы итерации, после которых пользователь входит заново. */
  renewStatuses: renewStatusesSchema,
  /** Сеансов открытой модели; готовятся за `poolOverSeconds` до начала расписания. */
  pool: Schema.optionalKey(whole(1, USER_POOL_MAX)),
  poolOverSeconds: Schema.optionalKey(whole(0, 3600)),
})
export type UserOptions = typeof userOptionsSchema.Type
export const USER_OPTIONS: UserOptions = { timeoutSeconds: 60, retryTimes: 3, retryDelayMs: 5000, renewStatuses: [] }

type Sided<P> = Readonly<{ id: string; userSetup?: P; userTeardown?: P }>
/** Программы пользователей плана: их шаги — тоже шаги прогона. */
export const userSides = <P>({ workflows }: Readonly<{ workflows: readonly Sided<P>[] }>) =>
  workflows.flatMap(({ id, userSetup, userTeardown }) => [
    ...(userSetup === undefined ? [] : [{ id, role: "user_setup" as const, program: userSetup }]),
    ...(userTeardown === undefined ? [] : [{ id, role: "user_teardown" as const, program: userTeardown }]),
  ])
