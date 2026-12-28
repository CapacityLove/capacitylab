import { HttpError } from "../http"

/**
 * Работа с почтой, кодами и сессиями: сообщение ошибки drizzle содержит запрос и его параметры, то есть почту и токен.
 * В лог уходит только имя действия.
 */
export async function quiet<A>(action: string, work: () => Promise<A>): Promise<A> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new Error(`${action}_failed`)
  }
}
