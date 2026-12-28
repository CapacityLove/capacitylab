import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { renderRegions } from "../shared/analysis/report"
import { partLabel } from "../src/parts"
import { mediaHostsOf, mediaMembersOf, mediaPerMachineOf, mediaVideoOf } from "../shared/engine-load"
import { asc, eq } from "drizzle-orm"
import { runParts, runs } from "../src/db"
import { call, db, type Fake, fakeLauncher, issueKey } from "./helpers"

// openspec/changes/livekit-media: хост медиасервера — только из списка ключа; медиаучастников на машину не больше 120.
const start = (fake: Fake, key: string, idem: string, body: unknown) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idem }, env })

/** Стол из `size` мест: каждый берёт токен LiveKit и держит игру `holdMs` по WebSocket; `rate` столов в секунду. */
const mediaPlan = (host: string, rate: number, size = 10, holdMs = 60_000) => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-media-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [
    { id: "op_token", method: "GET", path: "/token", headers: {} },
    { id: "op_ws", method: "GET", path: "/ws", headers: {}, websocket: true },
  ],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "game",
      deploymentId: "target",
      operationId: "op_token",
      program: {
        id: "game",
        name: "Game",
        steps: [
          { stepId: "token", operationId: "op_token" },
          {
            stepId: "play",
            operationId: "op_ws",
            websocket: {
              media: {
                when: { contains: "start" },
                livekit: {
                  tokenPath: ["/api/lobbies/", "$room.id", "/livekit-token"],
                  tokenPointer: "/token",
                  urlPointer: "/url",
                  host,
                  publish: "speech",
                  subscribe: true,
                },
              },
              messages: [{ holdMs }],
            },
          },
        ],
      },
      role: "load" as const,
      arrivals: { kind: "open" as const },
      room: { size },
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
      drainSeconds: 10,
    },
  ],
})

describe("livekit-media: допуск Worker", () => {
  it("A LiveKit host outside the key is refused: 403 host_not_allowed с именем хоста, без списания", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 500, max_duration_s: 3600 })
    const refused = await start(fake, key, "media-host", { spec: mediaPlan("livekit.example.com", 0.1), region: "fra" })
    expect(refused.status, JSON.stringify(refused.body)).toBe(403)
    expect(refused.body.error.code).toBe("host_not_allowed")
    expect(refused.body.error.message).toContain("livekit.example.com")
    expect(fake.state.started).toHaveLength(0)
  })

  it("Media over one machine is split by whole rooms: 60 столов по 10 голосом (600 участников) — 5 машин по 120", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, {
      credits: 5000,
      max_duration_s: 3600,
      hosts: ["shop.example.com", "livekit.example.com"],
    })
    const started = await start(fake, key, "media-many", { spec: mediaPlan("livekit.example.com", 1), region: "fra" })
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    expect(started.body.target.machines).toBe(5)
    expect(fake.state.started).toHaveLength(5)
  })

  it("стол из 10 с хостом ключа принимается, и медиа дороже той же игры без медиа", async () => {
    const quote = async (plan: unknown, idem: string) => {
      const fake = fakeLauncher()
      const { key } = await issueKey(fake, {
        credits: 5000,
        max_duration_s: 3600,
        hosts: ["shop.example.com", "livekit.example.com"],
      })
      const started = await start(fake, key, idem, { spec: plan, region: "fra" })
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      return started.body.price as number
    }
    const withMedia = mediaPlan("livekit.example.com", 0.1)
    const plain = structuredClone(withMedia) as any
    delete plain.workflows[0].program.steps[1].websocket.media
    expect(await quote(withMedia, "media-ok")).toBeGreaterThan(await quote(plain, "media-plain"))
  })

  it("видео — по потокам (участники × места с камерой): 6 столов по 10 — 2 машины, 4 стола — дороже тех же 4 без видео", async () => {
    const camera = (plan: any) => {
      plan.workflows[0].program.steps[1].websocket.media.livekit.video = "camera"
      return plan
    }
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, {
      credits: 5000,
      max_duration_s: 3600,
      hosts: ["shop.example.com", "livekit.example.com"],
    })
    const six = camera(mediaPlan("livekit.example.com", 0.1))
    expect(mediaVideoOf(six)).toEqual({ members: 60, streams: 600 })
    const split = await start(fake, key, "media-video-many", { spec: six, region: "fra" })
    expect(split.status, JSON.stringify(split.body)).toBe(202)
    expect(split.body.target.machines).toBe(2)
    const quote = async (plan: unknown, idem: string) => {
      const fake = fakeLauncher()
      const { key } = await issueKey(fake, {
        credits: 5000,
        max_duration_s: 3600,
        hosts: ["shop.example.com", "livekit.example.com"],
      })
      const started = await start(fake, key, idem, { spec: plan, region: "fra" })
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      return started.body.price as number
    }
    const audio = mediaPlan("livekit.example.com", 0.1, 10, 30_000) as any
    const four = camera(structuredClone(audio))
    expect(mediaVideoOf(four).streams).toBeLessThanOrEqual(400)
    expect(mediaVideoOf(audio)).toEqual({ members: 0, streams: 0 })
    expect(await quote(four, "media-video-ok")).toBeGreaterThan(await quote(audio, "media-audio-ok"))
  })

  it("план: хосты и медиаучастники в пике (частота × места × удержание)", () => {
    const plan = mediaPlan("LiveKit.example.com", 0.1) as any
    expect(mediaHostsOf(plan)).toEqual(["livekit.example.com"])
    expect(mediaMembersOf(plan)).toBe(60)
  })

  it("партии дольше расписания: в игре не больше столов, чем стартует за всё расписание", () => {
    const plan = mediaPlan("livekit.example.com", 0.1) as any
    plan.workflows[0].phases[0].durationSeconds = 40
    plan.workflows[0].program.steps[1].websocket.messages = [{ holdMs: 2_400_000 }]
    expect(mediaMembersOf(plan)).toBe(40)
  })
})

describe("media-machines: медиа сверх одной машины делится на машины целыми комнатами", () => {
  /** `tables` столов по 10 с камерами: стол в 10 s, каждый играет 10 s сверх расписания — все в игре одновременно. */
  const tablesPlan = (tables: number, video = true) => {
    const plan = mediaPlan("livekit.example.com", 0.1, 10, tables * 10_000) as any
    plan.workflows[0].phases[0].durationSeconds = tables * 10
    if (video) plan.workflows[0].program.steps[1].websocket.media.livekit.video = "camera"
    return plan
  }
  const startTables = async (plan: unknown, idem: string, extra: Record<string, unknown> = { region: "fra" }) => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, {
      credits: 50_000,
      max_duration_s: 3600,
      hosts: ["shop.example.com", "livekit.example.com"],
    })
    return { fake, keyId: key_id, started: await start(fake, key, idem, { spec: plan, ...extra }) }
  }
  const partsOf = async (id: string) =>
    db
      .select({ region: runParts.region, segment: runParts.segment, price: runParts.price })
      .from(runParts)
      .where(eq(runParts.runId, id))
      .orderBy(asc(runParts.part))

  it("10 столов с камерами (1000 потоков) — 3 машины в одном регионе, у каждой не больше 4 целых столов, цена — сумма машин", async () => {
    const plan = tablesPlan(10)
    expect(mediaVideoOf(plan)).toEqual({ members: 100, streams: 1000 })
    expect(mediaPerMachineOf(plan, 3)).toMatchObject({ members: 40, streams: 400 })
    expect(mediaPerMachineOf(plan, 2).streams).toBeGreaterThan(400)
    const { fake, started } = await startTables(plan, "media-ten")
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    expect(fake.state.started.map((job) => [job.region, job.part])).toEqual([
      ["fra", 0],
      ["fra", 1],
      ["fra", 2],
    ])
    const parts = await partsOf(started.body.id)
    expect(parts.map((part: any) => part.segment)).toEqual(["0:1/3", "1/3:2/3", "2/3:1"])
    expect(new Set(parts.map((part: any) => part.price)).size).toBe(1)
    expect(started.body.price).toBe(parts[0]!.price * 3)
    expect(started.body.target).toMatchObject({ region: "fra", machines: 3 })
  })

  it("части одного региона называются по номеру: fra #1, fra #2", () => {
    const parts = [
      { region: "fra", part: 0 },
      { region: "fra", part: 1 },
    ]
    expect(partLabel(parts, parts[1]!)).toBe("fra #2")
    expect(partLabel([{ region: "iad", part: 0 }, ...parts], { region: "iad", part: 0 })).toBe("iad")
    const html = renderRegions({
      regions: [
        { region: "fra", weight: 1, share: 0.5, lost: true },
        { region: "fra", weight: 1, share: 0.5, lost: true },
      ],
    } as any)
    expect(html).toContain("fra #1")
    expect(html).toContain("fra #2")
  })

  it("4 стола с камерами — одна машина, как прежде; голосовой план тоже на одной машине", async () => {
    for (const [plan, idem] of [
      [tablesPlan(4), "media-four"],
      [tablesPlan(10, false), "media-ten-audio"],
    ] as const) {
      const { fake, started } = await startTables(plan, idem)
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      expect(fake.state.started).toHaveLength(1)
      expect(fake.state.started[0]!.part).toBe(0)
      // Прогон на одной машине — одна часть с весом 1 и ценой всего прогона (run-as-one-part).
      expect(await partsOf(started.body.id)).toEqual([
        expect.objectContaining({ segment: "0:1", price: started.body.price }),
      ])
      expect(started.body.target.machines).toBeUndefined()
    }
  })

  // #749
  it("32 стола — 8 машин, больше прогон не берёт: 36 столов — 422, заявки в D1 нет", async () => {
    const most = await startTables(tablesPlan(32), "media-most")
    expect(most.started.status, JSON.stringify(most.started.body)).toBe(202)
    expect(most.fake.state.started).toHaveLength(8)
    const over = await startTables(tablesPlan(36), "media-over")
    expect(over.started.status, JSON.stringify(over.started.body)).toBe(422)
    expect(over.started.body.error).toMatchObject({ code: "media_over_limit", machines_needed: 9, max_machines: 8 })
    expect(await db.select({ id: runs.id }).from(runs).where(eq(runs.keyId, over.keyId))).toEqual([])
  })

  it("больше 8 машин — 422 с числом машин; несколько регионов — 422, без списания", async () => {
    const { fake, started } = await startTables(tablesPlan(50), "media-fifty")
    expect(started.status, JSON.stringify(started.body)).toBe(422)
    expect(started.body.error).toMatchObject({ code: "media_over_limit", machines_needed: 13, max_machines: 8 })
    expect(fake.state.started).toHaveLength(0)
    const regions = await startTables(tablesPlan(10), "media-regions", { regions: { fra: 1, iad: 1 } })
    expect(regions.started.status, JSON.stringify(regions.started.body)).toBe(422)
    expect(regions.started.body.error).toMatchObject({ code: "media_over_limit", machines_needed: 3 })
    expect(regions.fake.state.started).toHaveLength(0)
  })
})

describe("livekit-media: сводка", () => {
  it("провалы медиа одной причиной принимаются: движок пишет только встреченные причины", async () => {
    const { Schema } = await import("effect")
    const { MediaSummary } = await import("../shared/analysis/summary")
    const media = {
      step: "play",
      participants: 30,
      cancelled: 0,
      connect_ms: { med: 0, p95: 0, p99: 0 },
      first_ms: { med: 0, p95: 0, p99: 0 },
      packets: 0,
      loss: 0,
      jitter_ms: 0,
      in_kbps: 0,
      out_kbps: 0,
      tracks: { expected: 0, received: 0 },
      failed: { token: 30 },
    }
    expect(Schema.decodeUnknownExit(MediaSummary)(media)._tag).toBe("Success")
    expect(
      Schema.decodeUnknownExit(MediaSummary, { onExcessProperty: "error" })({ ...media, failed: { other: 1 } })._tag,
    ).toBe("Failure")
  })
})

describe("кабинет: прогон на нескольких машинах идёт частями", () => {
  it("части — у регионов и у media-machines, не у одной машины", async () => {
    const { hasParts } = await import("../src/runs")
    expect(hasParts({ region: "fra", machines: 3 } as never)).toBe(true)
    expect(hasParts({ regions: [{ region: "fra", weight: 1 }] } as never)).toBe(true)
    expect(hasParts({ region: "fra" } as never)).toBe(false)
    expect(hasParts({ region: "fra", machines: 1 } as never)).toBe(false)
  })
})
