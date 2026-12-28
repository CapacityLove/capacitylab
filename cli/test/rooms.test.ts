import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec, planRefusals } from "../spec.js"
import { parseSlo } from "../search.js"
import { roomsFolder } from "./rooms-fixture.js"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const read = (edit?: (text: string) => string) => {
  const dir = roomsFolder(edit)
  dirs.push(dir)
  return readLoadFolder(dir)
}
const refusal = (edit: (text: string) => string) => {
  const folder = read(edit)
  return Result.isFailure(folder) ? formatLoadFolderRefusal(folder.failure) : "accepted"
}
const target = "https://game.example.com"

describe("rooms and protobuf in LOAD/", () => {
  test("the game of the design compiles: a room of 10, seats, the protobuf codec and session templates", () => {
    const folder = read()
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const compiled = compileExecutionSpec(folder.success, { target, rps: 0.05, durationSeconds: 600 })
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    const workflow = compiled.success.plan.workflows[0]!
    expect(workflow.room).toEqual({ size: 10 })
    const steps = (workflow.program as unknown as { steps: Array<Record<string, any>> }).steps
    expect(steps.map((step) => step["seats"])).toEqual([undefined, [0], [1, 2, 3, 4, 5, 6, 7, 8, 9], undefined])
    const ws = steps[3]!["websocket"]
    expect(ws.codec.protobuf.send).toBe("table.v1.ClientMessage")
    expect(ws.heartbeat).toEqual({ everyMs: 5000, value: { heartbeat: { timestamp: 0 } } })
    expect(ws.answers[0]).toMatchObject({
      after: { minMs: 2000, maxMs: 6000 },
      value: { nominate: { target_seat: { $random: { min: 1, max: 10 } } } },
      reply: { timeoutMs: 2000 },
    })
    expect(ws.messages).toEqual([
      { reply: { pointer: "/request_id", equals: 1 }, timeoutMs: 10_000 },
      { barrier: "seated", timeoutMs: 60_000 },
      { timeoutMs: 10_000, seats: [0] },
      { expect: { pointer: "/game_end", present: true }, timeoutMs: 1_200_000 },
    ])
    // The lobby of seat 0 reaches the message of every seat as a value of the room.
    expect(JSON.stringify(steps[3]!["replacements"])).toContain("$room.steps.create.outputs.lobby")
  })

  test("load-rooms, smoke: one room of size members", () => {
    const folder = read()
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const compiled = compileExecutionSpec(folder.success, { target, smoke: true })
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    expect(compiled.success.plan.workflows[0]).toMatchObject({
      arrivals: { kind: "once" },
      maxInFlight: 10,
      room: { size: 10 },
    })
  })

  test("load-websocket, A misspelled field is refused", () => {
    expect(
      refusal((text) => text.replace("start_game: {without_host: true}", "start_gmae: {without_host: true}")),
    ).toContain("table.v1.ClientMessage has no field start_gmae")
    expect(
      refusal((text) => text.replace("{pointer: /game_end, present: true}", "{pointer: /game_ends, present: true}")),
    ).toContain("table.v1.ServerMessage has no field game_ends")
  })

  test("load-websocket, Present on a scalar is refused", () => {
    expect(
      refusal((text) => text.replace("{pointer: /request_id, equals: 1}", "{pointer: /request_id, present: true}")),
    ).toContain("present applies to a message, a oneof member or a proto3 optional field")
  })

  test("load-websocket, contains with a codec is refused", () => {
    expect(refusal((text) => text.replace("{pointer: /request_id, equals: 1}", "{contains: ok}"))).toContain(
      "match them by pointer",
    )
  })

  test("load-websocket, A session over an hour", () => {
    expect(refusal((text) => text.replace("timeout: 20m", "timeout: 59m"))).toContain(
      "A session lasts at most 60 minutes",
    )
    expect(refusal((text) => text.replace("timeout: 20m", "timeout: 61m"))).toContain("timeout is 1ms…60m")
  })

  test("load-rooms, A room in the closed model", () => {
    expect(
      refusal((text) =>
        text.replace("model: {kind: open, nominalRate: 0.05}", "model: {kind: closed, users: 10, maxRate: 1}"),
      ),
    ).toContain("Rooms need the open model")
  })

  test("load-rooms, seats outside the room and $room without a room are refused", () => {
    expect(refusal((text) => text.replace('seats: ["1-9"]', 'seats: ["1-10"]'))).toContain(
      "seats of a room of 10 are 0…9",
    )
    expect(refusal((text) => text.replace("  rooms: {game: {size: 10}}\n", ""))).toContain("belong to a room")
  })

  test("load-rooms, $room.steps of a step run by several seats is refused", () => {
    expect(
      refusal((text) => text.replace("x-capacitylab-room: {seats: [0]}", "x-capacitylab-room: {seats: [0, 1]}")),
    ).toContain("run by exactly one seat")
  })

  test("load-rooms, a barrier name reached twice is refused", () => {
    expect(
      refusal((text) =>
        text.replace(
          "            - send: {request_id: 2, start_game",
          "            - barrier: seated\n            - send: {request_id: 2, start_game",
        ),
      ),
    ).toContain("Barrier seated is already in this workflow")
  })

  test("load-rooms, a room refuses a capacity search", () => {
    const folder = read()
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const compiled = compileExecutionSpec(folder.success, {
      target,
      adaptiveHold: true,
      stages: [{ targetRps: 0.05, durationSeconds: 600 }],
    })
    expect(Result.isFailure(compiled) ? compiled.failure : "").toContain("drop --adaptive-hold")
  })

  // room-search: --search of a scenario with rooms counts games in play at once.
  const search = (from: number, to: number, slo: string, hold?: { holdMinSeconds: number; holdMaxSeconds: number }) => {
    const parsed = parseSlo(slo)
    if (Result.isFailure(parsed)) throw new Error(parsed.failure)
    return {
      search: {
        fromRps: from,
        toRps: to,
        precision: 0.1,
        holdMinSeconds: 20,
        holdMaxSeconds: 120,
        holdDefaulted: hold === undefined,
        ...hold,
      },
      slo: parsed.success,
    }
  }
  const compileSearch = (options: ReturnType<typeof search>, edit?: (text: string) => string) => {
    const folder = read(edit)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    return compileExecutionSpec(folder.success, { target, ...options })
  }

  test("load-rooms, A room search judged by handshakes", () => {
    const compiled = compileSearch(search(2, 16, "p95<800ms"))
    expect(Result.isFailure(compiled) ? compiled.failure : "").toContain("use reply_pXX and/or errors instead of pXX")
    const streamSlo = compileSearch(search(2, 16, "first_event_p95<2s,errors<5%"))
    expect(Result.isFailure(streamSlo) ? streamSlo.failure : "").toContain("does not judge streaming first_event")
  })

  test("room-search: --search 2..16 plans rooms in play, whole numbers, hold 2m..5m and the scenario's units", () => {
    const compiled = compileSearch(search(2, 16, "reply_p95<800ms,errors<5%"))
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    const { plan } = compiled.success
    expect(plan.search).toEqual({
      fromMilli: 2000,
      toMilli: 16000,
      precision: 0.1,
      unit: "rooms",
      units: { one: "game", many: "games" },
      roomStartEveryMs: 20_000,
    }) // the scenario rate 0.05: a room every 20 s
    expect(plan.adaptiveHold).toEqual({ minSeconds: 120 })
    expect(plan.workflows[0]?.phases).toEqual([expect.objectContaining({ durationSeconds: 300, rateMilli: 1000 })])
    expect(plan.stopConditions?.conditions).toEqual([
      { label: "SLO", bounds: [{ metric: "reply", percentile: 95, maxMs: 800 }], errorRatio: 0.05 },
    ])
    // An explicit --hold stays.
    const held = compileSearch(search(2, 16, "errors<5%", { holdMinSeconds: 60, holdMaxSeconds: 240 }))
    expect(Result.isSuccess(held) ? held.success.plan.adaptiveHold : undefined).toEqual({ minSeconds: 60 })
    // Shorter than three reply windows of 30 s: the stage could never pass.
    const short = compileSearch(search(2, 16, "reply_p95<800ms", { holdMinSeconds: 20, holdMaxSeconds: 60 }))
    expect(Result.isFailure(short) ? short.failure : "").toContain("hold.max must be at least 90s")
  })

  test("room-search: fractional bounds and a session that measures nothing are refused", () => {
    const fraction = compileSearch(search(0.5, 4, "errors<5%"))
    expect(Result.isFailure(fraction) ? fraction.failure : "").toContain("whole numbers with 1 <= from <= to")
    const silent = compileSearch(search(2, 4, "errors<5%"), (text) =>
      text
        .replace(/              reply: \{pointer: \/request_ack, present: true\}\n              timeout: 2s\n/u, "")
        .replace("              reply: {pointer: /request_id, equals: 1}\n", "")
        .replace(
          /            - expect: \{pointer: \/game_end, present: true\}\n              timeout: 20m\n/u,
          "            - hold: 20m\n",
        ),
    )
    expect(Result.isFailure(silent) ? silent.failure : "").toContain(
      "needs an answer with reply or a message with reply or expect",
    )
    // A reply in websocket.answers measures replies even when messages have neither reply nor expect.
    const answersOnly = compileSearch(search(2, 4, "errors<5%"), (text) =>
      text
        .replace("              reply: {pointer: /request_id, equals: 1}\n", "")
        .replace(
          "            - expect: {pointer: /game_end, present: true}\n              timeout: 20m\n",
          "            - hold: 20m\n",
        ),
    )
    expect(Result.isSuccess(answersOnly)).toBe(true)
  })
})

describe("ws-named-moves: moves measured by name", () => {
  test("named moves reach the plan: an answer and a message with reply", () => {
    const folder = read((text) =>
      text
        .replace(
          "              reply: {pointer: /request_ack, present: true}\n",
          "              reply: {pointer: /request_ack, present: true}\n              name: nominate\n",
        )
        .replace(
          "              reply: {pointer: /request_id, equals: 1}\n",
          "              reply: {pointer: /request_id, equals: 1}\n              name: join\n",
        ),
    )
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const compiled = compileExecutionSpec(folder.success, { target, rps: 0.05, durationSeconds: 600 })
    if (Result.isFailure(compiled)) throw new Error(compiled.failure)
    const ws = (compiled.success.plan.workflows[0]!.program as unknown as { steps: Array<Record<string, any>> })
      .steps[3]!["websocket"]
    expect(ws.answers[0].name).toBe("nominate")
    expect(ws.messages[0]).toEqual({ reply: { pointer: "/request_id", equals: 1 }, name: "join", timeoutMs: 10_000 })
  })

  test("A name without a reply is refused", () => {
    expect(
      refusal((text) =>
        text.replace(
          "            - send: {request_id: 2, start_game: {without_host: true}}\n",
          "            - send: {request_id: 2, start_game: {without_host: true}}\n              name: start\n",
        ),
      ),
    ).toContain("it needs a reply to measure")
    expect(
      refusal((text) =>
        text.replace(
          "            - expect: {pointer: /game_end, present: true}\n",
          "            - expect: {pointer: /game_end, present: true}\n              name: game_end\n",
        ),
      ),
    ).toContain("it needs a reply to measure")
    expect(
      refusal((text) =>
        text.replace(
          "              reply: {pointer: /request_ack, present: true}\n",
          "              reply: {pointer: /request_ack, present: true}\n              name: Nominate\n",
        ),
      ),
    ).toContain("A move name is [a-z][a-z0-9_]")
  })
})

describe("ws-named-moves: names across the plan", () => {
  test("one move name in two WebSocket steps is refused", async () => {
    const { planMovesRefusal } = await import("../spec.js")
    const step = (id: string, name: string) => ({ stepId: id, websocket: { answers: [{ name }], messages: [] } })
    const refusal = (...workflows: unknown[]) => planMovesRefusal(workflows as Parameters<typeof planMovesRefusal>[0])
    const w1 = (...steps: unknown[]) => ({ id: "w1", program: { steps } })
    expect(refusal(w1(step("a", "attack"), step("b", "defend")))).toBeUndefined()
    expect(refusal(w1(step("a", "attack"), step("b", "attack")))).toContain(
      '"attack" is used in WebSocket steps w1/a and w1/b',
    )
    expect(refusal(w1(step("a", "attack")), { id: "w2", program: { steps: [step("a", "attack")] } })).toContain(
      '"attack" is used in WebSocket steps w1/a and w2/a',
    )
  })
})

describe("число вне диапазона поля protobuf", () => {
  const draws = "{random: {min: 1, max: 10}}"
  test("литерал и граница random — отказ check с местом", () => {
    expect(refusal((text) => text.replace(draws, "3000000000"))).toContain(
      "field target_seat takes int32, 3000000000 is out of range",
    )
    expect(refusal((text) => text.replace(draws, "{random: {min: 1, max: 3000000000}}"))).toContain("out of range")
  })
  test("столбец таблицы в ответе и в сообщении — отказ check со строкой", () => {
    const at = (column: string, edit: (text: string) => string) => {
      const dir = roomsFolder(edit, 3, column)
      dirs.push(dir)
      const folder = readLoadFolder(dir)
      if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
      return planRefusals(folder.success)
    }
    const answer = (text: string) => text.replace(draws, '"$inputs.user#/seat"')
    const message = (text: string) =>
      text.replace(
        "{request_id: 2, start_game: {without_host: true}}",
        '{nominate: {target_seat: "$inputs.user#/seat"}}',
      )
    for (const edit of [answer, message]) {
      expect(at("2147483648", edit)).toEqual([
        "game.play: field target_seat takes int32, 2147483648 is out of range (data users, row 1, column seat)",
      ])
      expect(at("2147483647", edit)).toEqual([])
    }
  })
})
