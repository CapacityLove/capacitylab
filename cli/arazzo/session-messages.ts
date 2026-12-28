// Список сообщений сессии WebSocket и потока gRPC плоским: блок `repeat` раскрыт между своими метками, и номер элемента
// остаётся номером сообщения в теле операции.
import { Predicate } from "effect"

type Path = readonly PropertyKey[]
type Message = Readonly<Record<string, unknown>>
export type AuthoredRepeat = Readonly<{
  count?: number
  for?: string | number
  until?: Message | readonly Message[]
  max?: number
  every?: string | number
  messages: readonly Message[]
}>
/** `late`: значение вычисляется при отправке, а не один раз до открытия, — в повторе и в `onConnected`. */
export type FlatMessage =
  | Readonly<{ kind: "message"; message: Message; at: Path; late: boolean }>
  | Readonly<{ kind: "start"; repeat: AuthoredRepeat; at: Path }>
  | Readonly<{ kind: "end"; at: Path }>

export const repeatOf = (message: Message): AuthoredRepeat | undefined =>
  message["repeat"] as AuthoredRepeat | undefined

export const flatMessages = (messages: readonly Message[]): readonly FlatMessage[] =>
  messages.flatMap((message, index): readonly FlatMessage[] => {
    const repeat = repeatOf(message)
    if (repeat === undefined) return [{ kind: "message", message, at: [index], late: false }]
    const at: Path = [index, "repeat"]
    return [
      { kind: "start", repeat, at },
      ...(Array.isArray(repeat.messages) ? repeat.messages : []).map(
        (inner: Message, place: number): FlatMessage => ({
          kind: "message",
          message: inner,
          at: [...at, "messages", place],
          late: true,
        }),
      ),
      { kind: "end", at },
    ]
  })

/** Сообщения `onConnected`: уходят после каждого открытия. */
export const helloMessages = (messages: readonly Message[]): readonly FlatMessage[] =>
  messages.map((message, index) => ({ kind: "message", message, at: [index], late: true }))

/** Значение вычисляет сессия при каждой отправке: в круге повтора, после открытия и с переменной сессии. */
export const rendersLate = (item: FlatMessage): boolean =>
  item.kind === "message" &&
  "send" in item.message &&
  (item.late || /"\$session\./u.test(JSON.stringify(item.message["send"]) ?? ""))

/** Тело операции: элемент i — сообщение i, `null` у того, что отправляет не она. */
export const messagesPayload = (messages: readonly Message[]): readonly unknown[] =>
  flatMessages(messages).map((item) =>
    item.kind === "message" && "send" in item.message && !rendersLate(item) ? item.message["send"] : null,
  )

/** Тело шага WebSocket: после сообщений — `auth` входа Socket.IO. */
export const socketPayload = (session: Message): readonly unknown[] => {
  const messages = Array.isArray(session["messages"]) ? (session["messages"] as readonly unknown[]) : []
  const { auth } = (session["socketio"] ?? {}) as { auth?: unknown }
  return [...messagesPayload(messages.filter(Predicate.isObject) as Message[]), ...(auth === undefined ? [] : [auth])]
}
