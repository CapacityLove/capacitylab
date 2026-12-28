import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { profileCredits } from "../profiles.js"
import { compileExecutionSpec, profileEngineOf } from "../spec.js"
import { admitPlan } from "../../shared/admission.js"
import { requirementsOf } from "../../shared/requirements.js"
import { engineCpus } from "../../shared/generator-size.js"
import { iterationBoundsOf, mediaHostsOf, mediaMembersOf, mediaPerMachineOf } from "../../shared/engine-load.js"

const tempDirs: string[] = []
const toneOgg = readFileSync(join(import.meta.dir, "../../generator/engine/internal/media/clips/tone.ogg"))
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function folderFor(
  voiceYaml: string,
  options: {
    clip?: { name: string; contentType: string; bytes: Buffer }
    extraSteps?: string
    workflowId?: string
    load?: string
    roles?: string
    beforeVoice?: string
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-voice-"))
  tempDirs.push(dir)
  const clip = options.clip ?? { name: "welcome", contentType: "audio/ogg", bytes: toneOgg }
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data", "welcome.ogg"), clip.bytes)
  const dataLines =
    clip.name === "none"
      ? ""
      : `data:\n  welcomeCharge: {path: "data/welcome.ogg", filename: "welcome.ogg", contentType: "${clip.contentType}"}\n`
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "voice.example.com"\narazzo: "scenario.arazzo.yaml"\nopenapi:\n  kind: "none"\n${dataLines}secrets: []\n---\nVoice test.\n`,
  )
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "voice.example.com"\narazzo: "scenario.arazzo.yaml"\nopenapi:\n  kind: "none"\n${dataLines}secrets: []\n---\nVoice test.\n`,
  )
  writeFileSync(
    join(dir, "scenario.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "voice", version: "1"}
sourceDescriptions:
  - {name: target, url: "https://voice.example.com", type: openapi}
workflows:
  - workflowId: ${options.workflowId ?? "call"}
    summary: call
    steps:
      - stepId: start
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1v1~1public~1embed~1init/post"
        requestBody:
          contentType: application/json
          payload: {token: "test"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {session: "$response.body#/session_token"}
${options.beforeVoice ?? ""}        x-capacitylab-voice:
${voiceYaml}
${options.extraSteps ?? ""}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 1}
  mix: {${options.workflowId ?? "call"}: 1}
  objective: {kind: none}
  units: {${options.workflowId ?? "call"}: {one: call, many: calls}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${options.load ?? ""}${options.roles ?? ""}`,
  )
  return dir
}

const dograhVoice = `          smallwebrtc:
            signaling: "wss://dograh.example.com/api/v1/ws/public/signaling/{$response.body#/session_token}"
            host: "dograh.example.com"
            ice:
              get: "/api/v1/public/embed/turn-credentials/{$response.body#/session_token}"
              optional: true
              urls: "/uris"
              username: "/username"
              credential: "/password"
            iceTransportPolicy: all
            iceServers:
              - {urls: ["stun:stun.l.google.com:19302"]}
          turns:
            - {say: tone}
            - {listen: {timeout: 10s, silence: 500ms, thresholdDb: -40}}`

const livekitVoice = `          livekit:
            token: "$response.body#/token"
            url: "wss://livekit.example.com"
            host: "livekit.example.com"
          turns:
            - {say: welcomeCharge}
            - {listen: {timeout: 10s}}
            - {hold: 1s}`

function load(dir: string) {
  return readLoadFolder(dir)
}
function refusal(dir: string): string {
  const result = readLoadFolder(dir)
  return Result.isFailure(result) ? JSON.stringify(result.failure) : "SUCCESS"
}

function compile(dir: string) {
  const parsed = load(dir)
  if (Result.isFailure(parsed)) throw new Error(JSON.stringify(parsed.failure))
  const res = compileExecutionSpec(parsed.success, { target: "https://voice.example.com", rps: 1, durationSeconds: 30 })
  if (Result.isFailure(res)) throw new Error(JSON.stringify(res.failure))
  return res.success
}

describe("voice-agents: format and check", () => {
  test("compiles a Dograh SmallWebRTC call with turns and ICE credentials", () => {
    const compiled = compile(folderFor(dograhVoice))
    const plan = compiled.plan
    const step = plan.workflows[0]!.program.steps[0]! as Record<string, unknown>
    expect(step["voice"]).toEqual({
      transport: "smallwebrtc",
      host: "dograh.example.com",
      turns: [
        { kind: "say", clip: "tone", durationMs: 1020 },
        { kind: "listen", timeoutMs: 10000, silenceMs: 500, thresholdDb: -40 },
      ],
      smallwebrtc: {
        signaling: "wss://dograh.example.com/api/v1/ws/public/signaling/{$response.body#/session_token}",
        ice: {
          get: "/api/v1/public/embed/turn-credentials/{$response.body#/session_token}",
          optional: true,
          urls: "/uris",
          username: "/username",
          credential: "/password",
        },
        iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
        iceTransportPolicy: "all",
      },
    })
    expect(mediaHostsOf(plan)).toEqual(["dograh.example.com"])
  })

  test("compiles a LiveKit call with a referenced token, literal url and audio/ogg clip file in plan.files", () => {
    const compiled = compile(folderFor(livekitVoice))
    const plan = compiled.plan
    const step = plan.workflows[0]!.program.steps[0]! as Record<string, unknown>
    expect(step["voice"]).toMatchObject({
      transport: "livekit",
      host: "livekit.example.com",
      turns: [
        { kind: "say", clip: "welcomeCharge", durationMs: 1020 },
        { kind: "listen", timeoutMs: 10000, silenceMs: 2000, thresholdDb: -40 },
        { kind: "hold", ms: 1000 },
      ],
      livekit: { token: "$response.body#/token", url: "wss://livekit.example.com" },
    })
    expect(plan.files?.["welcomeCharge"]).toMatchObject({ format: "binary", contentType: "audio/ogg" })
    expect(iterationBoundsOf(plan.workflows[0]!).held).toBeGreaterThanOrEqual(12.02)
    expect(mediaHostsOf(plan)).toEqual(["livekit.example.com"])
  })

  test("refuses wrong transports, host mismatch, bad turns and unsupported clips", () => {
    const wrongHost = dograhVoice.replace('host: "dograh.example.com"', 'host: "other.example.com"')
    expect(refusal(folderFor(wrongHost))).toContain("not the host of signaling")

    const both = livekitVoice.replace(
      "          turns:",
      `          smallwebrtc: {signaling: "wss://livekit.example.com/x", host: "livekit.example.com"}\n          turns:`,
    )
    expect(refusal(folderFor(both))).toContain("exactly one transport")

    const wav = Buffer.from(toneOgg)
    expect(
      refusal(folderFor(livekitVoice, { clip: { name: "welcome", contentType: "audio/wav", bytes: wav } })),
    ).toContain("not a WAV file")

    const badRate = Buffer.from(toneOgg)
    const head = badRate.indexOf("OpusHead")
    badRate.writeUInt32LE(16000, head + 12)
    const badOgg = refusal(
      folderFor(livekitVoice, { clip: { name: "welcome", contentType: "audio/ogg", bytes: badRate } }),
    )
    expect(badOgg).toContain("48 kHz")

    const badThreshold = dograhVoice
      .replace("thresholdDb: -40", "thresholdDb: -5")
      .replace("thresholdDb: -40", "thresholdDb: -5")
    const badSilence = dograhVoice.replace("thresholdDb: -40", "thresholdDb: -70")
    expect(refusal(folderFor(badSilence))).toContain("between -60 and -10")

    const absoluteIce = dograhVoice.replace('get: "/api/v1/public/embed', 'get: "https://evil.example/api')
    expect(refusal(folderFor(absoluteIce))).toContain("relative path")
    expect(
      refusal(
        folderFor(
          dograhVoice.replace("turn-credentials/{$response.body#/session_token}", "turn-credentials/{$session_token}"),
        ),
      ),
    ).toContain("not a supported voice reference")
    void badThreshold
  })

  test("refuses voice steps in structured, setup/background, rooms or combined with stream/websocket", () => {
    expect(refusal(folderFor(livekitVoice, { beforeVoice: "        x-capacitylab-stream: sse\n" }))).toContain(
      "either a voice call or a streaming response",
    )
    expect(
      refusal(folderFor(livekitVoice, { beforeVoice: "        x-capacitylab-websocket: {messages: [{send: {}}]}\n" })),
    ).toContain("either a voice call or a WebSocket session")
    const rooms = folderFor(livekitVoice, { load: `  rooms:\n    call: {size: 2}\n` })
    expect(refusal(rooms)).toContain("rooms workflow")
  })
})
describe("voice-agents: capacity search quote", () => {
  test("30-second voice calls at 20 calls/s compile into a turn SLO search and split across 5 machines", () => {
    const voice = `          smallwebrtc:
            signaling: "wss://dograh.example.com/api/v1/ws/public/signaling/{$response.body#/session_token}"
            host: "dograh.example.com"
          turns:
            - {listen: {timeout: 30s, silence: 1s}}`
    const parsed = load(folderFor(voice))
    if (Result.isFailure(parsed)) throw new Error(JSON.stringify(parsed.failure))
    const res = compileExecutionSpec(parsed.success, {
      target: "https://voice.example.com",
      search: { fromRps: 2, toRps: 20, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 80 },
      slo: { bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }] },
      adaptiveHold: true,
    })
    if (Result.isFailure(res)) throw new Error(JSON.stringify(res.failure))
    const plan = res.success.plan
    expect(plan.search).toBeDefined()
    expect(plan.stopConditions?.conditions[0]).toMatchObject({
      bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }],
    })
    expect(mediaMembersOf(plan)).toBe(600)
    expect(mediaPerMachineOf(plan, 5).members).toBe(120)
  })

  test("turn SLO is refused on an HTTP-only document", () => {
    const dir = folderFor(
      '          livekit:\n            token: "$response.body#/token"\n            url: wss://livekit.example.com\n            host: livekit.example.com\n          turns: [{say: tone}]',
      { workflowId: "call" },
    )
    const arazzo = join(dir, "scenario.arazzo.yaml")
    const fs = require("node:fs") as typeof import("node:fs")
    const text = fs.readFileSync(arazzo, "utf8")
    // Drop the voice extension: the same workload is plain HTTP now.
    fs.writeFileSync(
      arazzo,
      text
        .replace("        x-capacitylab-voice:\n", "        __drop__:\n")
        .replace(/        __drop__:[\s\S]*?x-capacitylab-load:/u, "x-capacitylab-load:"),
    )
    const plain = load(dir)
    if (Result.isFailure(plain)) throw new Error(JSON.stringify(plain.failure))
    const res = compileExecutionSpec(plain.success, {
      target: "https://voice.example.com",
      search: { fromRps: 2, toRps: 20, precision: 0.1, holdMinSeconds: 20, holdMaxSeconds: 80 },
      slo: { bounds: [{ metric: "turn", percentile: 95, maxMs: 2000 }] },
    })
    expect(Result.isFailure(res)).toBe(true)
    if (Result.isFailure(res)) expect(res.failure).toContain("turn applies only to voice steps")
  })

  test("a profile's price is the service's: a voice participant weighs in the machine", () => {
    const parsed = load(folderFor(livekitVoice))
    if (Result.isFailure(parsed)) throw new Error(JSON.stringify(parsed.failure))
    const profile = { name: "calls", rps: 5, durationSeconds: 60 }
    const compiled = compileExecutionSpec(parsed.success, {
      target: "https://voice.example.com",
      rps: 5,
      durationSeconds: 60,
    })
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    const { engine, drainS = 0, machines } = Result.getOrThrow(admitPlan(compiled.success.plan))
    const machine = machines ?? { count: 1, load: engine }
    const credits = Math.ceil((60 + drainS) / 60) * engineCpus(machine.load) * machine.count
    expect(engineCpus(machine.load)).toBeGreaterThan(1)
    expect(profileCredits(profile, 1, 0, 0, [1], profileEngineOf(parsed.success, profile))).toBe(credits)
  })
})

describe("clips detectors hear", () => {
  const wav = (rate: number, channels: number, seconds: number, level = 8000) => {
    const samples = Math.round(rate * seconds) * channels
    const d = Buffer.alloc(44 + samples * 2)
    d.write("RIFF", 0, "latin1")
    d.writeUInt32LE(36 + samples * 2, 4)
    d.write("WAVEfmt ", 8, "latin1")
    d.writeUInt32LE(16, 16)
    d.writeUInt16LE(1, 20)
    d.writeUInt16LE(channels, 22)
    d.writeUInt32LE(rate, 24)
    d.writeUInt32LE(rate * channels * 2, 28)
    d.writeUInt16LE(channels * 2, 32)
    d.writeUInt16LE(16, 34)
    d.write("data", 36, "latin1")
    d.writeUInt32LE(samples * 2, 40)
    for (let i = 0; i < samples; i++) d.writeInt16LE(Math.round(Math.sin(i / 7) * level), 44 + i * 2)
    return d
  }
  const withFile = (bytes: Buffer, contentType: string) =>
    folderFor(dograhVoice.replace("{say: tone}", "{say: welcomeCharge}"), {
      clip: { name: "welcome", contentType, bytes },
    })
  const turn = (dir: string) => {
    const plan = compile(dir).plan
    const step = plan.workflows[0]!.program.steps[0]! as { voice: { turns: readonly unknown[] } }
    return { plan, first: step.voice.turns[0] }
  }
  test("a language by name and a WAV need the engine that has them", () => {
    const named = turn(folderFor(dograhVoice.replace("{say: tone}", "{say: speech-ru}")))
    expect(named.first).toEqual({ kind: "say", clip: "speech-ru", durationMs: 2880 })
    expect([...requirementsOf(named.plan).keys()]).toContain("media.clips")
    const file = turn(withFile(wav(48_000, 2, 1.01), "audio/wav"))
    expect(file.first).toEqual({ kind: "say", clip: "welcomeCharge", durationMs: 1020 })
    expect([...requirementsOf(file.plan).keys()]).toContain("media.clips")
    expect([...requirementsOf(turn(folderFor(dograhVoice)).plan).keys()]).not.toContain("media.clips")
  })
  test("anything else is refused with the ffmpeg command", () => {
    expect(refusal(withFile(wav(44_100, 1, 1), "audio/wav"))).toContain("44100 Hz")
    for (const [bytes, type] of [
      [wav(44_100, 1, 1), "audio/wav"],
      [Buffer.from("ID3 mp3"), "audio/mpeg"],
    ] as const)
      expect(refusal(withFile(bytes, type)).replaceAll("\\", "")).toContain(
        'ffmpeg -i "data/welcome.ogg" -t 30 -ac 1 -ar 48000',
      )
    expect(refusal(withFile(wav(16_000, 1, 1, 20), "audio/wav"))).toContain("silent")
    expect(refusal(withFile(wav(8000, 1, 31), "audio/wav"))).toContain("20 ms–30 s")
  })
})
