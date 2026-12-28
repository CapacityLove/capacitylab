import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { roomsFolder } from "./rooms-fixture.js"

// openspec/changes/livekit-media: медиа — элемент WebSocket-сессии (x-capacitylab-websocket.media.livekit).
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const SESSION = "        x-capacitylab-websocket:\n"
const TOKEN = 'token: {get: "/api/lobbies/{$room.steps.create.outputs.lobby}/livekit-token", pointer: /token}'
const withMedia = (livekit: string) => (text: string) =>
  text.replace(SESSION, `${SESSION}          media:\n            livekit: ${livekit}\n`)
const read = (edit: (text: string) => string) => {
  const dir = roomsFolder(edit)
  dirs.push(dir)
  return readLoadFolder(dir)
}
const refusal = (livekit: string, more: (text: string) => string = (text) => text) => {
  const folder = read((text) => more(withMedia(livekit)(text)))
  return Result.isFailure(folder) ? formatLoadFolderRefusal(folder.failure) : "accepted"
}
const target = "https://game.example.com"
const playOf = (livekit: string) => {
  const folder = read(withMedia(livekit))
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  const compiled = compileExecutionSpec(folder.success, { target, rps: 0.05, durationSeconds: 600 })
  if (Result.isFailure(compiled)) throw new Error(compiled.failure)
  const steps = (compiled.success.plan.workflows[0]!.program as unknown as { steps: Array<Record<string, any>> }).steps
  return steps.find((step) => step["websocket"] !== undefined)!
}

describe("livekit-media in LOAD/", () => {
  test("Ten players join the table's media: media opens inside the game session on its event, the token from the lobby", () => {
    const server = playOf(
      `{when: {pointer: /game_end, present: true}, ${TOKEN}, url: "wss://lk.example.com", host: lk.example.com, subscribe: server}`,
    )
    expect(server["websocket"].media.livekit.subscribe).toBe("server")
    const play = playOf(
      `{when: {pointer: /game_end, present: true}, ${TOKEN}, url_pointer: /url, host: LiveKit.Example.com, publish: {audio: speech}}`,
    )
    expect(play["websocket"].media).toEqual({
      when: { pointer: "/game_end", present: true },
      livekit: {
        tokenPath: ["/api/lobbies/", "$room.steps.create.outputs.lobby", "/livekit-token"],
        tokenPointer: "/token",
        urlPointer: "/url",
        host: "livekit.example.com",
        publish: "speech",
        subscribe: true,
      },
    })
  })

  test("video: camera publishes VP8 with the audio; none or no video leaves it out of the plan", () => {
    const cam = playOf(
      `{when: {pointer: /game_end, present: true}, ${TOKEN}, url: "wss://lk.example.com", host: lk.example.com, subscribe: server, publish: {video: camera}}`,
    )
    expect(cam["websocket"].media.livekit).toMatchObject({ publish: "speech", video: "camera", subscribe: "server" })
    const none = playOf(
      `{when: {pointer: /game_end, present: true}, ${TOKEN}, url: "wss://lk.example.com", host: lk.example.com, publish: {audio: tone, video: none}}`,
    )
    expect(none["websocket"].media.livekit.publish).toBe("tone")
    expect(none["websocket"].media.livekit).not.toHaveProperty("video")
  })

  test("a literal wss url on the host's port", () => {
    const play = playOf(
      `{when: {pointer: /game_end, present: true}, ${TOKEN}, url: "wss://lk.example.com:443", host: lk.example.com, subscribe: none}`,
    )
    expect(play["websocket"].media.livekit).toMatchObject({
      url: "wss://lk.example.com:443",
      host: "lk.example.com",
      subscribe: false,
    })
  })

  test("refusals: both url forms, a non-wss url, another host or port, a bad token path, a field the codec lacks", () => {
    const when = "when: {pointer: /game_end, present: true}"
    expect(refusal(`{${when}, ${TOKEN}, host: lk.example.com}`)).toContain("url (wss://…) or url_pointer")
    expect(refusal(`{${when}, ${TOKEN}, url: "https://lk.example.com", host: lk.example.com}`)).toContain("wss://")
    expect(refusal(`{${when}, ${TOKEN}, url: "wss://lk.example.com:8443", host: lk.example.com}`)).toContain(
      "is not the host of url",
    )
    expect(
      refusal(`{${when}, token: {get: "api/token", pointer: /token}, url_pointer: /url, host: lk.example.com}`),
    ).toContain("token.get is a path")
    expect(
      refusal(
        `{${when}, token: {get: "/t/{$response.body#/id}", pointer: /token}, url_pointer: /url, host: lk.example.com}`,
      ),
    ).toContain("is not a whole $inputs")
    expect(
      refusal(`{when: {pointer: /no_such_field, present: true}, ${TOKEN}, url_pointer: /url, host: lk.example.com}`),
    ).toContain("no_such_field")
  })

  test("media in a setup workflow is refused", () => {
    const setup = (text: string) => text.replace("x-capacitylab-load:\n", "x-capacitylab-load:\n  setup: game\n")
    expect(
      refusal(`{when: {pointer: /game_end, present: true}, ${TOKEN}, url_pointer: /url, host: lk.example.com}`, setup),
    ).toContain("cannot join media")
  })
})
