// `--live` закрытого CLI: страница хода прогона на 127.0.0.1. Наружу не слушает, внешних адресов в странице нет,
// остановить прогон с неё нельзя.
import { once } from "node:events"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { EngineProgress } from "./local-runner.js"
import { LIVE_PAGE } from "./live-page.js"

const HOST = "127.0.0.1"
/** Старше этого история хранится по точке на десять секунд: счётчики снимка накопленные, и пропуск ничего не теряет. */
const FRESH_S = 600
const OLD_STEP_S = 10
/** Сколько ждать читателей, пока им досылается отчёт. */
const CLOSE_MS = 1000
/** Разрешён только свой код страницы и отчёта: чужих адресов нет ни у одного вида содержимого. */
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** Снимок без разреза по шагам: таблице шагов хватает последнего. */
export type LivePoint = Pick<EngineProgress, "sent" | "failed" | "p99_ms" | "in_flight"> & { elapsed_s: number }

export function thinHistory(points: readonly LivePoint[]): LivePoint[] {
  const edge = (points.at(-1)?.elapsed_s ?? 0) - FRESH_S
  return points.filter(
    ({ elapsed_s }, index) =>
      elapsed_s > edge ||
      index === 0 ||
      Math.floor(elapsed_s / OLD_STEP_S) !== Math.floor((points[index - 1]?.elapsed_s ?? 0) / OLD_STEP_S),
  )
}

const event = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

export type LivePage = Readonly<{
  url: string
  progress: (snapshot: EngineProgress) => void
  /** Прогон кончился: отчёт — открытым вкладкам и всем, кто откроет страницу позже. */
  finish: (report: string) => void
  /** Досылает начатое и закрывает порт; зависшая вкладка ждать не заставит. */
  close: () => Promise<void>
}>

/** Открывает страницу; порт занят или недоступен — ошибка, прогон идёт без неё. */
export async function openLivePage(title: string, port = 0): Promise<LivePage> {
  let history: LivePoint[] = []
  let last: EngineProgress | undefined
  let report: string | undefined
  const readers = new Set<ServerResponse>()
  const server: Server = createServer((request, response) => {
    const { host = "" } = request.headers
    const own = (server.address() as { port: number } | null)?.port
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, {
        "content-type": `${type}; charset=utf-8`,
        "content-security-policy": POLICY,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
        // Без этого вкладка держала бы соединение и после конца прогона.
        connection: "close",
      })
      response.end(body)
    }
    // Чужая страница, увёдшая своё имя на 127.0.0.1, приходит со своим `Host`.
    if (host !== `${HOST}:${own}` && host !== `localhost:${own}`) return send(403, "text/plain", "forbidden\n")
    if (request.method !== "GET") return send(405, "text/plain", "only GET\n")
    if (request.url === "/") return send(200, "text/html", report ?? LIVE_PAGE(title))
    if (request.url !== "/events") return send(404, "text/plain", "not found\n")
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "close",
    })
    response.write(event("history", history))
    if (last !== undefined) response.write(event("progress", last))
    if (report !== undefined) return void response.end(event("report", report))
    readers.add(response)
    response.on("close", () => readers.delete(response))
  })
  server.listen(port, HOST)
  // Занятый порт приходит событием `error`: `once` отвечает им отказом.
  await once(server, "listening")
  server.on("error", () => {})
  // Открытая страница сама по себе процесс не держит.
  server.unref()
  let closing: Promise<void> | undefined
  const shut = async () => {
    const late = setTimeout(() => server.closeAllConnections(), CLOSE_MS)
    const closed = once(server, "close")
    server.close()
    await closed
    clearTimeout(late)
  }
  return {
    url: `http://${HOST}:${(server.address() as { port: number }).port}/`,
    progress(snapshot) {
      last = snapshot
      const { elapsed_s = 0, sent, failed, p99_ms, in_flight } = snapshot
      history = thinHistory([...history, { elapsed_s, sent, failed, p99_ms, in_flight }])
      const text = event("progress", snapshot)
      // Читатель не успевает: точка ему пропадает, счётчики следующей её покроют.
      for (const reader of readers) if (!reader.writableNeedDrain) reader.write(text)
    },
    finish(html) {
      report = html
      for (const reader of readers) reader.end(event("report", html))
    },
    // Повторный вызов ждёт того же закрытия: событие `close` приходит один раз.
    close: () => (closing ??= shut()),
  }
}
