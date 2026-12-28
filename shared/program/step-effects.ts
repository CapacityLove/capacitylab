// Память пользователя закрытой модели и действия шага, которые её меняют (`data.user-state`).
import { Schema } from "effect"
import { NAME } from "./ids"
import { saveFields } from "./capture-files"
import { deliverFields } from "./deliveries"
import { onePut, storePutFields } from "./stores"

export const USER_VALUES_MAX = 32
/** `$user.id` и `$user.iteration` есть у каждого пользователя: своим значением их не назвать. */
export const USER_BUILT_IN: readonly string[] = ["id", "iteration"]
const userName = Schema.String.check(
  Schema.isPattern(new RegExp(`^${NAME}$`, "u"), { message: "Expected a value name" }),
)
const few = <A>(values: Readonly<Record<string, A>>) =>
  Object.keys(values).length <= USER_VALUES_MAX || `At most ${USER_VALUES_MAX} values of a user`

/** Что пользователь помнит между своими итерациями. */
export const userStateSchema = Schema.Struct({
  /** Без поля — cookie; значения `values` помнятся всегда. */
  keep: Schema.optionalKey(
    Schema.Array(Schema.Literals(["cookies", "connections", "cache"])).check(Schema.isMaxLength(3), Schema.isUnique()),
  ),
  /** Начальные значения. */
  values: Schema.optionalKey(Schema.Record(userName, Schema.Json).check(Schema.makeFilter(few))),
  /** Доля итераций, которые продолжает прежний посетитель; без поля — все. */
  returning: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
})
export type UserState = typeof userStateSchema.Type

export const effectOnSchema = Schema.Literals(["success", "failure", "always"])
const userChange = {
  on: Schema.optionalKey(effectOnSchema),
  set: Schema.optionalKey(Schema.Record(userName, Schema.Json).check(Schema.makeFilter(few))),
  reset: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(true),
      Schema.Array(userName).check(Schema.isMinLength(1), Schema.isMaxLength(USER_VALUES_MAX)),
    ]),
  ),
}
/** Настройка шага `user`: одно изменение памяти. */
export const userChangeSchema = Schema.Struct(userChange).check(
  Schema.makeFilter((change) => change.set !== undefined || change.reset !== undefined || "Expected `set` or `reset`"),
)
export const stepEffectSchema = Schema.Union([
  Schema.Struct({ do: Schema.Literal("user"), ...userChange }),
  Schema.Struct({ do: Schema.Literal("put"), ...storePutFields }).check(onePut),
  Schema.Struct({ do: Schema.Literal("save"), ...saveFields }),
  Schema.Struct({ do: Schema.Literal("deliver"), ...deliverFields }),
  /** Итерация ждёт, пока отправленное этим же шагом дойдёт. */
  Schema.Struct({ do: Schema.Literal("await"), delivery: deliverFields.delivery }),
])
export type StepEffect = typeof stepEffectSchema.Type
