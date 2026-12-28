// Voice step LOAD/ (`x-capacitylab-voice`, voice-agents): проверки `check` и компиляция в форму плана.
// Транспорт один: LiveKit (token/url/host) или Pipecat SmallWebRTC (signaling/host/ice...); turns — say/listen/hold
// с заранее закодированными Ogg Opus клипами. Чистые функции.
import { MAX_SESSION_MS, parseSessionDurationMs } from "../stop.js"
import { type DocumentSteps, documentSteps, roomSizeOf } from "./document-steps.js"
import { hostPort } from "./media-step.js"
import type { StepIssue } from "./websocket-step.js"

type Path = readonly PropertyKey[]

export type VoiceBinary = Readonly<{ filename?: string; contentType: string; content: string }>
export type VoiceContext = Readonly<{
  binaryFiles?: Readonly<Record<string, VoiceBinary>>
  room?: boolean
}>

export type AuthoredVoiceTurn =
  | Readonly<{ say: string }>
  | Readonly<{ listen?: Readonly<{ timeout?: string | number; silence?: string | number; thresholdDb?: number }> }>
  | Readonly<{ hold: string | number }>

export type AuthoredIce = Readonly<{
  get?: string
  optional?: boolean
  urls?: string
  username?: string
  credential?: string
}>
export type AuthoredIceServer = Readonly<{
  urls: string | readonly string[]
  username?: string
  credential?: string
}>
export type AuthoredLiveKit = Readonly<{ token: string; url: string; host: string }>
export type AuthoredSmallWebRTC = Readonly<{
  signaling: string
  host: string
  ice?: AuthoredIce
  iceServers?: readonly AuthoredIceServer[]
  iceTransportPolicy?: "all" | "relay"
}>
export type AuthoredVoice = Readonly<{
  livekit?: AuthoredLiveKit
  smallwebrtc?: AuthoredSmallWebRTC
  turns: readonly AuthoredVoiceTurn[]
}>

const HOST = /^[a-z0-9.-]+(:\d{1,5})?$/u
const VALUE_REF = /^\$(?:response\.body|steps\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_-]+)(?:#.*)?$/u
const TEMPLATE_REF = /\{(\$[^{}]+)\}/gu
const PLACEHOLDER_REF = /^\$(?:response\.body#[^#\s]*|steps\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_-]+(?:#[^#\s]*)?)$/u
const BUILTIN_CLIPS: Readonly<Record<string, number>> = {
  speech: 4020,
  "speech-en-2": 4300,
  "speech-ru": 2880,
  "speech-es": 2760,
  "speech-de": 3120,
  tone: 1020,
}
const BUILTIN_NAMES = Object.keys(BUILTIN_CLIPS).join(", ")
const WAV_RATES = [8000, 12_000, 16_000, 24_000, 48_000]
/** Тише этого 20 мс — тишина. */
const QUIET_DB = -50
/** Готовая команда вместо «перекодируйте сами». */
const ffmpegHint = (file: string) =>
  `convert it: ffmpeg -i ${JSON.stringify(file)} -t 30 -ac 1 -ar 48000 -c:a libopus -frame_duration 20 clip.ogg, and declare it as audio/ogg`

const DEFAULT_LISTEN_TIMEOUT_MS = 10_000
const DEFAULT_LISTEN_SILENCE_MS = 2_000
const DEFAULT_THRESHOLD_DB = -40
const MAX_SCRIPT_MS = 60 * 60 * 1000
const MAX_CLIP_MS = 30_000
const MAX_CLIP_BYTES = 1_048_576
const MIN_CLIP_MS = 20

export type CompiledVoiceTurn =
  | Readonly<{ kind: "say"; clip: string; durationMs: number }>
  | Readonly<{ kind: "listen"; timeoutMs: number; silenceMs: number; thresholdDb: number }>
  | Readonly<{ kind: "hold"; ms: number }>

export type CompiledVoice = Readonly<{
  transport: "livekit" | "smallwebrtc"
  host: string
  turns: readonly CompiledVoiceTurn[]
  livekit?: Readonly<{ token: string; url: string }>
  smallwebrtc?: Readonly<{
    signaling: string
    ice?: Readonly<{ get?: string; optional?: boolean; urls?: string; username?: string; credential?: string }>
    iceServers?: readonly AuthoredIceServer[]
    iceTransportPolicy?: "all" | "relay"
  }>
}>

function parseOggOpus(data: Uint8Array): { durationMs: number; frames: number } | string {
  let pos = 0
  let packet: number[] = []
  const packets: Uint8Array[] = []
  while (pos + 27 <= data.length) {
    if (data[pos] !== 0x4f || data[pos + 1] !== 0x67 || data[pos + 2] !== 0x67 || data[pos + 3] !== 0x53)
      return "not an Ogg stream"
    const segments = data[pos + 26]!
    if (pos + 27 + segments > data.length) return "truncated Ogg page"
    const lacing = data.subarray(pos + 27, pos + 27 + segments)
    let body = pos + 27 + segments
    const bodyBytes = lacing.reduce((a, b) => a + b, 0)
    if (body + bodyBytes > data.length) return "truncated Ogg page"
    for (const len of lacing) {
      packet.push(...data.subarray(body, body + len))
      body += len
      if (len < 255) {
        packets.push(Uint8Array.from(packet))
        packet = []
      }
    }
    pos = body
  }
  if (pos !== data.length) return "trailing garbage in Ogg stream"
  if (packets.length < 3) return "Ogg stream has no Opus audio packets"
  const head = packets[0]!
  if (head.length < 19 || new TextDecoder().decode(head.subarray(0, 8)) !== "OpusHead")
    return "Ogg stream is not Opus (OpusHead missing)"
  const channels = head[9]!
  if (channels < 1 || channels > 2) return "Opus clip must be mono or stereo"
  const inputRate = head[12]! | (head[13]! << 8) | (head[14]! << 16) | (head[15]! << 24)
  if (inputRate !== 48000) return `Opus clip must be 48 kHz (OpusHead says ${inputRate} Hz)`
  const tags = packets[1]!
  if (new TextDecoder().decode(tags.subarray(0, 8)) !== "OpusTags") return "Ogg Opus clip has no OpusTags header"
  let total = 0
  let frames = 0
  for (const p of packets.slice(2)) {
    if (p.length === 0) return "empty Opus packet"
    const toc = p[0]!
    const config = toc >> 3
    const code = toc & 3
    const unit =
      config < 12
        ? [10, 20, 40, 60][config % 4]!
        : config < 16
          ? [10, 20][(config - 12) % 2]!
          : [2.5, 5, 10, 20][(config - 16) % 4]!
    let count = 1
    if (code === 1) count = 2
    else if (code === 2 || code === 3) return "Opus packets with code 2/3 are not 20 ms frames"
    const dur = unit * count
    if (Math.abs(dur - 20) > 1e-6) return `Opus clip packets must be 20 ms (got ${dur} ms)`
    total += dur
    frames++
  }
  if (frames === 0) return "Ogg Opus clip has no audio frames"
  return { durationMs: Math.round(total), frames }
}

/** WAV PCM16: движок сам сожмёт его в Opus кадрами по 20 мс. */
function parseWav(data: Uint8Array): { durationMs: number } | string {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const tag = (at: number) => new TextDecoder("latin1").decode(data.subarray(at, at + 4))
  if (data.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return "not a WAV file"
  let channels = 0
  let rate = 0
  for (let at = 12; at + 8 <= data.length; ) {
    const size = Math.min(view.getUint32(at + 4, true), data.length - at - 8)
    const body = at + 8
    if (tag(at) === "fmt ") {
      const coding = size < 16 ? 0 : view.getUint16(body, true)
      if ((coding !== 1 && coding !== 0xfffe) || view.getUint16(body + 14, true) !== 16) return "it is not 16-bit PCM"
      channels = view.getUint16(body + 2, true)
      rate = view.getUint32(body + 4, true)
      if (channels < 1 || channels > 2) return "it must be mono or stereo"
      if (!WAV_RATES.includes(rate))
        return `its rate is ${rate} Hz, and only ${WAV_RATES.join(", ")} Hz go into Opus as they are`
    }
    if (tag(at) === "data") {
      if (rate === 0) return "it has no format before the data"
      const samples = Math.floor(size / 2 / channels)
      const step = (rate / 50) * channels
      let loudest = 0
      for (let from = 0; from < samples * channels; from += step) {
        let energy = 0
        const to = Math.min(from + step, samples * channels)
        for (let i = from; i < to; i++) energy += (view.getInt16(body + 2 * i, true) / 32768) ** 2
        loudest = Math.max(loudest, energy / step)
      }
      if (10 * Math.log10(loudest) <= QUIET_DB) return `it is silent: nothing in it is louder than ${QUIET_DB} dBFS`
      return { durationMs: Math.ceil(samples / (rate / 50)) * 20 }
    }
    at = body + size + (size % 2)
  }
  return "it has no data"
}

function clipDuration(name: string, ctx: VoiceContext): { durationMs: number } | { error: string; path: Path } {
  if (Object.hasOwn(BUILTIN_CLIPS, name)) return { durationMs: BUILTIN_CLIPS[name]! }
  const file = ctx.binaryFiles?.[name]
  if (file === undefined)
    return {
      error: `Unknown voice clip "${name}": declare it under README data as an audio/ogg or audio/wav file, or use ${BUILTIN_NAMES}`,
      path: [],
    }
  const kind = file.contentType.toLowerCase()
  const hint = ffmpegHint(file.filename ?? name)
  if (kind !== "audio/ogg" && kind !== "audio/wav")
    return {
      error: `Voice clip "${name}" must be audio/ogg or audio/wav (declared ${file.contentType}); ${hint}`,
      path: [],
    }
  const bytes = Buffer.from(file.content, "base64")
  if (bytes.length > MAX_CLIP_BYTES)
    return { error: `Voice clip "${name}" is ${bytes.length} bytes; clips are at most 1 MiB`, path: [] }
  const parsed = kind === "audio/wav" ? parseWav(bytes) : parseOggOpus(bytes)
  if (typeof parsed === "string")
    return {
      error: `Voice clip "${name}" is not a valid ${kind === "audio/wav" ? "WAV" : "Ogg Opus 48 kHz 20 ms"} clip: ${parsed}; ${hint}`,
      path: [],
    }
  if (parsed.durationMs < MIN_CLIP_MS || parsed.durationMs > MAX_CLIP_MS)
    return { error: `Voice clip "${name}" lasts ${parsed.durationMs} ms; clips are 20 ms–30 s; ${hint}`, path: [] }
  return { durationMs: parsed.durationMs }
}

function checkTemplate(value: string, path: Path, issue: (path: Path, message: string) => void): void {
  let last = 0
  for (const match of value.matchAll(TEMPLATE_REF)) {
    const at = match.index ?? 0
    if (value.slice(last, at).includes("}")) issue(path, "Unbalanced } in template value")
    const ref = match[1]!
    if (!PLACEHOLDER_REF.test(ref))
      issue(
        path,
        `${ref} is not a supported voice reference: use {$response.body#/<pointer>} or {$steps.<stepId>.outputs.<name>}`,
      )
    last = at + match[0].length
  }
  if (value.slice(last).includes("{")) issue(path, "Unbalanced { in template value")
}

function checkValueRef(
  value: string,
  path: Path,
  issue: (path: Path, message: string) => void,
  allowLiteralWss = false,
): void {
  if (allowLiteralWss && value.startsWith("wss://") && !value.includes("{")) {
    try {
      const u = new URL(value)
      if (u.protocol !== "wss:" || u.username || u.password) issue(path, "voice URL must be a wss:// address")
    } catch {
      issue(path, "voice URL must be a wss:// address")
    }
    return
  }
  if (!VALUE_REF.test(value))
    issue(
      path,
      `${value.slice(0, 80)} is not a voice reference: use $response.body#/<pointer> or $steps.<stepId>.outputs.<name>`,
    )
}

function pointerPath(value: string, path: Path, issue: (path: Path, message: string) => void): void {
  if (value === "" || !value.startsWith("/") || value.startsWith("//"))
    issue(path, "pointer must be a JSON Pointer beginning with /")
}

function signalingHost(value: string): string | undefined {
  if (!value.startsWith("wss://")) return undefined
  const rest = value.slice("wss://".length)
  const end = rest.search(/[/?#]/u)
  const authority = end < 0 ? rest : rest.slice(0, end)
  if (authority === "" || authority.includes("@") || authority.includes("{") || authority.includes("}"))
    return undefined
  return authority
}

function checkHost(value: string, path: Path, issue: (path: Path, message: string) => void): boolean {
  if (!HOST.test(value.toLowerCase())) {
    issue(path, "host is the media host name with an optional port, e.g. livekit.example.com")
    return false
  }
  return true
}

export function voiceIssues(voice: AuthoredVoice, base: Path, ctx: VoiceContext): StepIssue[] {
  const issues: StepIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ path, message })
  const transports = Number(voice.livekit !== undefined) + Number(voice.smallwebrtc !== undefined)
  if (transports !== 1) {
    issue(base, "x-capacitylab-voice declares exactly one transport: livekit or smallwebrtc")
    return issues
  }
  if (voice.turns.length < 1 || voice.turns.length > 64) issue([...base, "turns"], "turns must contain 1–64 items")
  if (ctx.room === true)
    issue(base, "x-capacitylab-voice cannot be used in a rooms workflow: voice calls are independent iterations")

  let scriptMs = 0
  voice.turns.forEach((turn, index) => {
    const at = [...base, "turns", index]
    if ("say" in turn) {
      const name = turn.say
      if (typeof name !== "string" || name === "") {
        issue([...at, "say"], `say names a clip: ${BUILTIN_NAMES} or a declared audio/ogg or audio/wav data file`)
        return
      }
      const clip = clipDuration(name, ctx)
      if ("error" in clip) issue([...at, "say"], clip.error)
      else scriptMs += clip.durationMs
    } else if ("listen" in turn) {
      const listen = turn.listen ?? {}
      const timeout =
        listen.timeout === undefined
          ? DEFAULT_LISTEN_TIMEOUT_MS
          : parseSessionDurationMs(listen.timeout, MAX_SESSION_MS, 1)
      if (timeout === undefined) issue([...at, "listen", "timeout"], "listen.timeout is 1ms…60m")
      else scriptMs += timeout
      const silence =
        listen.silence === undefined ? DEFAULT_LISTEN_SILENCE_MS : parseSessionDurationMs(listen.silence, 10_000, 100)
      if (silence === undefined) issue([...at, "listen", "silence"], "listen.silence is 100ms…10s")
      if (
        listen.thresholdDb !== undefined &&
        !(typeof listen.thresholdDb === "number" && listen.thresholdDb >= -60 && listen.thresholdDb <= -10)
      )
        issue([...at, "listen", "thresholdDb"], "listen.thresholdDb is a number between -60 and -10 dBFS (default -40)")
    } else if ("hold" in turn) {
      const ms = parseSessionDurationMs(turn.hold, MAX_SESSION_MS, 1)
      if (ms === undefined) issue([...at, "hold"], "hold is a duration 1ms…60m")
      else scriptMs += ms
    } else {
      issue(at, "a voice turn is one of say, listen or hold")
    }
  })
  if (scriptMs > MAX_SCRIPT_MS)
    issue([...base, "turns"], `the turns script lasts ${Math.round(scriptMs / 1000)} s; the limit is 60 minutes`)

  if (voice.livekit !== undefined) {
    const lk = voice.livekit
    const at = [...base, "livekit"]
    const hostKind = checkHost(lk.host, [...at, "host"], issue)
    checkValueRef(lk.token, [...at, "token"], issue)
    if (lk.url.startsWith("wss://")) {
      try {
        const u = new URL(lk.url)
        if (u.protocol !== "wss:" || u.username || u.password)
          issue([...at, "url"], "url must be a wss:// address without credentials")
        else if (hostKind && hostPort(u.hostname, u.port) !== hostPort(lk.host.toLowerCase()))
          issue([...at, "host"], `host ${lk.host} is not the host of url (${u.host})`)
      } catch {
        issue([...at, "url"], "url must be a wss:// address")
      }
    } else checkValueRef(lk.url, [...at, "url"], issue)
  }

  if (voice.smallwebrtc !== undefined) {
    const sw = voice.smallwebrtc
    const at = [...base, "smallwebrtc"]
    const hostKind = checkHost(sw.host, [...at, "host"], issue)
    if (sw.signaling.startsWith("$")) {
      checkValueRef(sw.signaling, [...at, "signaling"], issue)
    } else {
      const auth = signalingHost(sw.signaling)
      if (auth === undefined)
        issue(
          [...at, "signaling"],
          "signaling must be a wss:// address (or a $response.body / $steps output reference)",
        )
      else if (hostKind && hostPort(auth, "") !== hostPort(sw.host.toLowerCase()))
        issue([...at, "host"], `host ${sw.host} is not the host of signaling (${auth})`)
      checkTemplate(sw.signaling, [...at, "signaling"], issue)
    }
    if (sw.iceTransportPolicy !== undefined && !["all", "relay"].includes(sw.iceTransportPolicy))
      issue([...at, "iceTransportPolicy"], "iceTransportPolicy is all or relay")
    if (sw.ice !== undefined) {
      const ice = sw.ice
      const iat = [...at, "ice"]
      if (ice.get === undefined)
        issue(
          [...iat, "get"],
          "ice.get is a relative path on host beginning with /, e.g. /api/v1/public/embed/turn-credentials/{$response.body#/session_token}",
        )
      else {
        if (!ice.get.startsWith("/") || ice.get.startsWith("//"))
          issue([...iat, "get"], "ice.get is a relative path on host beginning with / (no scheme or //)")
        if (/^https?:|^wss?:/iu.test(ice.get))
          issue([...iat, "get"], "ice.get is a relative path on host, not an absolute URL")
        const staticPart = ice.get.split("{", 1)[0]!
        if (/[?#\s]/u.test(staticPart))
          issue([...iat, "get"], "ice.get is a path: interpolation values go in {$…}, no query or spaces")
        checkTemplate(ice.get, [...iat, "get"], issue)
      }
      if (ice.optional !== undefined && typeof ice.optional !== "boolean")
        issue([...iat, "optional"], "ice.optional is true or false")
      if (ice.urls === undefined)
        issue([...iat, "urls"], "ice.urls is a JSON Pointer into the ICE response (e.g. /uris)")
      else pointerPath(ice.urls, [...iat, "urls"], issue)
      for (const key of ["username", "credential"] as const)
        if (ice[key] !== undefined) pointerPath(ice[key]!, [...iat, key], issue)
    }
    ;(sw.iceServers ?? []).forEach((server, index) => {
      const sat = [...at, "iceServers", index]
      const urls = typeof server.urls === "string" ? [server.urls] : [...server.urls]
      if (urls.length === 0 || urls.length > 8) issue([...sat, "urls"], "iceServers.urls needs 1–8 STUN/TURN URLs")
      for (const raw of urls) {
        let u: URL | undefined
        try {
          u = new URL(raw)
        } catch {
          u = undefined
        }
        if (u === undefined || !["stun:", "stuns:", "turn:", "turns:"].includes(u.protocol))
          issue([...sat, "urls"], `"${String(raw).slice(0, 80)}" is not a stun:/stuns:/turn:/turns: URL`)
      }
    })
  }
  return issues
}

/** The plan's `voice` of a step. */
export function compileVoice(voice: AuthoredVoice, ctx: VoiceContext = {}): CompiledVoice {
  const turns: CompiledVoiceTurn[] = voice.turns.map((turn) => {
    if ("say" in turn) {
      const clip = clipDuration(turn.say, ctx)
      return { kind: "say" as const, clip: turn.say, durationMs: "durationMs" in clip ? clip.durationMs : 20 }
    }
    if ("hold" in turn) {
      return { kind: "hold" as const, ms: parseSessionDurationMs(turn.hold, MAX_SESSION_MS, 1) ?? 1 }
    }
    const l = "listen" in turn ? (turn.listen ?? {}) : {}
    return {
      kind: "listen" as const,
      timeoutMs: parseSessionDurationMs(l.timeout, MAX_SESSION_MS, 1) ?? DEFAULT_LISTEN_TIMEOUT_MS,
      silenceMs: parseSessionDurationMs(l.silence, 10_000, 100) ?? DEFAULT_LISTEN_SILENCE_MS,
      thresholdDb: l.thresholdDb ?? DEFAULT_THRESHOLD_DB,
    }
  })
  if (voice.livekit !== undefined) {
    return {
      transport: "livekit",
      host: voice.livekit.host.toLowerCase(),
      turns,
      livekit: { token: voice.livekit.token, url: voice.livekit.url },
    }
  }
  const sw = voice.smallwebrtc!
  const ice = sw.ice
  return {
    transport: "smallwebrtc",
    host: sw.host.toLowerCase(),
    turns,
    smallwebrtc: {
      signaling: sw.signaling,
      ...(ice === undefined
        ? {}
        : {
            ice: {
              ...(ice.get === undefined ? {} : { get: ice.get }),
              ...(ice.optional === undefined ? {} : { optional: ice.optional }),
              ...(ice.urls === undefined ? {} : { urls: ice.urls }),
              ...(ice.username === undefined ? {} : { username: ice.username }),
              ...(ice.credential === undefined ? {} : { credential: ice.credential }),
            },
          }),
      ...(sw.iceServers === undefined ? {} : { iceServers: sw.iceServers }),
      ...(sw.iceTransportPolicy === undefined ? {} : { iceTransportPolicy: sw.iceTransportPolicy }),
    },
  }
}

/** Voice calls (`x-capacitylab-voice`) in the document: load workflows only, one kind of session a step. */
export function voiceDocumentIssues(
  document: DocumentSteps,
  binaryFiles: Readonly<Record<string, VoiceBinary>>,
): StepIssue[] {
  return documentSteps(document.workflows).flatMap(({ workflowId, step, at }) => {
    const voice = step["x-capacitylab-voice"]
    if (voice === undefined) return []
    const path: Path = [...at, "x-capacitylab-voice"]
    const room = roomSizeOf(document.load, workflowId) !== undefined
    const found: StepIssue[] = []
    const refuse = (message: string) => found.push({ path, message })
    if (document.roles.has(workflowId))
      refuse("setup, teardown and background workflows cannot run voice calls: put the step in a load workflow")
    if (room) refuse("A voice step cannot be used in a rooms workflow: voice calls are independent iterations")
    if (step["x-capacitylab-stream"] !== undefined)
      refuse("A step is either a voice call or a streaming response, not both")
    if (step["x-capacitylab-websocket"] !== undefined)
      refuse("A step is either a voice call or a WebSocket session, not both")
    return [...found, ...voiceIssues(voice, path, { binaryFiles, room })]
  })
}
