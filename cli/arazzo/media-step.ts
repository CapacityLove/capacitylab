// Медиа WebSocket-сессии LOAD/ (`x-capacitylab-websocket.media.livekit`, livekit-media): компиляция в форму плана
// и проверки `check` — путь токена (GET с авторизацией сессии), адрес сервера и его хост (Worker сверяет хост с
// хостами ключа). Чистые функции.
import { type DocumentSteps, documentSteps, roomSizeOf } from "./document-steps.js"
import type { StepIssue } from "./websocket-step.js"

type Path = readonly PropertyKey[]
type Match = Readonly<Record<string, unknown>> | readonly Readonly<Record<string, unknown>>[]
export type AuthoredMedia = Readonly<{
  when: Match
  token: Readonly<{ get: string; pointer: string }>
  url?: string
  url_pointer?: string
  host: string
  publish?: Readonly<{ audio?: "speech" | "tone" | "silence"; video?: "none" | "camera" }>
  subscribe?: "all" | "none" | "server"
}>

const HOST = /^[a-z0-9.-]+(:\d{1,5})?$/u
const PLACEHOLDER = /\{(\$[^{}]+)\}/gu
const ITERATION_VALUE =
  /^\$(inputs\.[A-Za-z0-9_.]+|steps\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_.-]+|room\.(id|seat|steps\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_.-]+))$/u
const pointerOk = (pointer: string) => pointer === "" || pointer.startsWith("/")

/** host:port with the default 443, lower case: how the engine compares the server's address with `host`. */
export function hostPort(host: string, port = ""): string {
  const [name, own] = host.toLowerCase().replace(/\.$/u, "").split(":")
  return `${name}:${port || own || "443"}`
}

/** Parts of the token path: literals and whole iteration values (`{$room.steps.create.outputs.lobby}`). */
export function tokenPath(get: string): string[] {
  const parts: string[] = []
  let last = 0
  for (const match of get.matchAll(PLACEHOLDER)) {
    if (match.index > last) parts.push(get.slice(last, match.index))
    parts.push(match[1]!)
    last = match.index + match[0].length
  }
  if (last < get.length) parts.push(get.slice(last))
  return parts
}

export function mediaIssues(media: AuthoredMedia, base: Path, room: boolean): StepIssue[] {
  const issues: StepIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ path, message })
  const host = media.host.toLowerCase()
  if (!HOST.test(host))
    issue([...base, "host"], "host is the LiveKit server's name with an optional port, e.g. livekit.example.com")
  if ((media.url === undefined) === (media.url_pointer === undefined))
    issue(
      base,
      "Give the server's address once: url (wss://…) or url_pointer (where the token response names it, e.g. /url)",
    )
  if (media.url !== undefined) {
    let url: URL | undefined
    try {
      url = new URL(media.url)
    } catch {
      url = undefined
    }
    if (url === undefined || url.protocol !== "wss:")
      issue([...base, "url"], "url is a wss:// address of the LiveKit server, e.g. wss://livekit.example.com")
    else if (hostPort(url.hostname, url.port) !== hostPort(host))
      issue([...base, "host"], `host ${media.host} is not the host of url (${url.host})`)
  }
  if (media.url_pointer !== undefined && !pointerOk(media.url_pointer))
    issue([...base, "url_pointer"], "url_pointer is a JSON Pointer into the token response, e.g. /url")
  if (!media.token.pointer.startsWith("/"))
    issue([...base, "token", "pointer"], "token.pointer is a JSON Pointer into the token response, e.g. /token")
  const get = media.token.get
  if (!get.startsWith("/") || get.startsWith("//"))
    issue(
      [...base, "token", "get"],
      "token.get is a path on the session's host, e.g. /api/lobbies/{$room.steps.create.outputs.lobby}/livekit-token",
    )
  for (const part of tokenPath(get)) {
    if (part.startsWith("$")) {
      if (!ITERATION_VALUE.test(part))
        issue([...base, "token", "get"], `${part} is not a whole $inputs, $steps or $room value`)
      else if (part.startsWith("$room.") && !room)
        issue(
          [...base, "token", "get"],
          "$room values belong to a room: declare x-capacitylab-load.rooms.<workflowId>: {size}",
        )
    } else if (/[{}?#\s]/u.test(part))
      issue([...base, "token", "get"], "token.get is a path: values go in {$…}, no query or spaces")
  }
  return issues
}

/** The plan form: `{when, livekit: {tokenPath, tokenPointer, url | urlPointer, host, publish, video?, subscribe}}`; `video` only for a camera. */
export function compileMedia(authored: Readonly<{ livekit: AuthoredMedia }>): unknown {
  const media = authored.livekit
  return {
    when: media.when,
    livekit: {
      tokenPath: tokenPath(media.token.get),
      tokenPointer: media.token.pointer,
      ...(media.url === undefined ? {} : { url: media.url }),
      ...(media.url_pointer === undefined ? {} : { urlPointer: media.url_pointer }),
      host: media.host.toLowerCase(),
      publish: media.publish?.audio ?? "speech",
      ...(media.publish?.video === "camera" ? { video: "camera" as const } : {}),
      subscribe: media.subscribe === "server" ? ("server" as const) : (media.subscribe ?? "all") === "all",
    },
  }
}

/** Media of WebSocket sessions (`x-capacitylab-websocket.media.livekit`): load workflows only, a valid token and host. */
export function mediaDocumentIssues({ workflows, load, roles }: DocumentSteps): StepIssue[] {
  return documentSteps(workflows).flatMap(({ workflowId, step, at }) => {
    const media = step["x-capacitylab-websocket"]?.media
    if (media === undefined) return []
    const path = [...at, "x-capacitylab-websocket", "media"]
    return [
      ...(roles.has(workflowId)
        ? [
            {
              path,
              message: "setup, teardown and background workflows cannot join media: put the session in a load workflow",
            },
          ]
        : []),
      ...mediaIssues(media.livekit, [...path, "livekit"], roomSizeOf(load, workflowId) !== undefined),
    ]
  })
}
