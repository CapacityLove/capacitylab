import { describe, expect, it } from "vitest"
import { env } from "cloudflare:workers"
import { mediaHostsOf, mediaMembersOf, mediaPerMachineOf } from "../shared/engine-load"
import { call, fakeLauncher, issueKey, type Fake } from "./helpers"

// voice-agents: голосовой звонок — медиаучастник; 30-секундный сценарий при 20 calls/s делится на 5 машин.
const start = (fake: Fake, key: string, idem: string, body: unknown) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idem }, env })

const voicePlan = (host: string, rate: number, scriptSec = 30, transport: "livekit" | "smallwebrtc" = "livekit") => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-voice-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [{ id: "op_call", method: "POST", path: "/api/v1/public/embed/init", headers: {} }],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "call",
      deploymentId: "target",
      operationId: "op_call",
      program: {
        id: "call",
        name: "Voice call",
        steps: [
          {
            stepId: "call",
            operationId: "op_call",
            successCriteria: [{ left: "$statusCode", op: "==", right: 200 }],
            outputs: { session: "$response.body#/session_token" },
            voice: {
              transport,
              host,
              ...(transport === "livekit"
                ? { livekit: { token: "$response.body#/token", url: "wss://" + host } }
                : {
                    smallwebrtc: {
                      signaling: "wss://" + host + "/api/v1/ws/public/signaling/{$response.body#/session_token}",
                      ice: {
                        get: "/api/v1/public/embed/turn-credentials/{$response.body#/session_token}",
                        optional: true,
                        urls: "/uris",
                        username: "/username",
                        credential: "/password",
                      },
                      iceTransportPolicy: "all",
                    },
                  }),
              turns: [
                { kind: "say", clip: "tone", durationMs: 1000 },
                { kind: "listen", timeoutMs: (scriptSec - 1) * 1000, silenceMs: 500, thresholdDb: -40 },
              ],
            },
          },
        ],
      },
      role: "load" as const,
      arrivals: { kind: "open" as const },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: 60,
          startRateMilli: rate * 1000,
          rateMilli: rate * 1000,
        },
      ],
      maxInFlight: 100,
      drainSeconds: 30,
    },
  ],
})

describe("voice-agents: допуск Worker", () => {
  it("A voice host outside the key is refused: 403 host_not_allowed with the host name, nothing charged", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 500, max_duration_s: 3600 })
    const refused = await start(fake, key, "voice-host", { spec: voicePlan("voice.example.com", 0.1), region: "fra" })
    expect(refused.status, JSON.stringify(refused.body)).toBe(403)
    expect(refused.body.error.code).toBe("host_not_allowed")
    expect(refused.body.error.message).toContain("voice.example.com")
    expect(fake.state.started).toHaveLength(0)
  })

  it("30-second voice calls at 20 calls/s (600 participants) split evenly across 5 machines of 120", async () => {
    const plan = voicePlan("voice.example.com", 20, 30, "smallwebrtc") as any
    expect(mediaHostsOf(plan)).toEqual(["voice.example.com"])
    expect(mediaMembersOf(plan)).toBe(600)
    expect(mediaPerMachineOf(plan, 5).members).toBe(120)
    expect(mediaPerMachineOf(plan, 4).members).toBe(150)
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, {
      credits: 50_000,
      max_duration_s: 3600,
      hosts: ["shop.example.com", "voice.example.com"],
    })
    const started = await start(fake, key, "voice-many", { spec: plan, region: "fra" })
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    expect(started.body.target.machines).toBe(5)
    expect(fake.state.started).toHaveLength(5)
  })

  it("pricing a voice run includes the media participant cost", async () => {
    const quote = async (plan: unknown, idem: string) => {
      const fake = fakeLauncher()
      const { key } = await issueKey(fake, {
        credits: 5000,
        max_duration_s: 3600,
        hosts: ["shop.example.com", "voice.example.com"],
      })
      const started = await start(fake, key, idem, { spec: plan, region: "fra" })
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      return started.body.price as number
    }
    const withVoice = voicePlan("voice.example.com", 0.1, 30)
    const plain = structuredClone(withVoice) as any
    delete plain.workflows[0].program.steps[0].voice
    expect(await quote(withVoice, "voice-price")).toBeGreaterThanOrEqual(await quote(plain, "voice-plain"))
  })
})
