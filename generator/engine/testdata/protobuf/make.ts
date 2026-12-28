// Writes table.v1.codec.json (what the compiler puts into the plan) and frames.jsonl (one made-up game, encoded by
// protobufjs, an encoder the engine does not use). Run from the repository root:
//   bun generator/engine/testdata/protobuf/make.ts
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import protobuf from "protobufjs"
import { protobufTypes, readProtoSchema } from "../../../../cli/protobuf-schema.js"

const at = (name: string) => join(import.meta.dir, name)
const proto = readFileSync(at("table.v1.proto"))
const [send, receive] = ["table.v1.ClientMessage", "table.v1.ServerMessage"] as const
const { root } = Result.getOrThrow(readProtoSchema("data/table.v1.proto", () => proto))
const types = Result.getOrThrow(protobufTypes(root, [send, receive]))
writeFileSync(at("table.v1.codec.json"), `${JSON.stringify({ send, receive, ...types }, null, 1)}\n`)

const schema = protobuf.parse(proto.toString(), { keepCase: true }).root
const lines: string[] = []
const frame = (dir: "in" | "out", body: Record<string, unknown>) => {
  const type = schema.lookupType(dir === "out" ? send : receive)
  const b64 = Buffer.from(type.encode(type.fromObject(body)).finish()).toString("base64")
  lines.push(JSON.stringify({ t: lines.length * 250, dir, b64 }))
}

const players = Array.from({ length: 10 }, (_, seat) => ({
  name: seat === 3 ? "Žofie 🎲" : `player-${seat}`,
  seat: seat + 1,
  ready: seat % 3 !== 0,
  rating: seat * 0.5 - 1.25,
}))
let request = 0
const ask = (body: Record<string, unknown>) => {
  frame("out", { request_id: ++request, ...body })
  frame("in", { request_id: request, request_ack: {} })
}
ask({ join_lobby: { lobby_id: "lobby-1" } })
for (let joined = 1; joined <= players.length; joined++)
  frame("in", { lobby: { id: "lobby-1", players: players.slice(0, joined), ...(joined > 5 ? { host_seat: 0 } : {}) } })
ask({ start_game: { without_host: true, roles: ["ROLE_CITIZEN", "ROLE_RIVAL", "ROLE_UNSPECIFIED"] } })
frame("in", { role_assignment: { seat_number: 4, role: "ROLE_RIVAL" } })
for (let round = 1; round <= 6; round++) {
  for (let seat = 1; seat <= 10; seat++) {
    const ends_at_ms = 1_800_000_000_000 + round * 60_000 + seat * 1_000
    frame("in", {
      phase_change: { phase: "GAME_PHASE_SPEAKING", round_number: round, current_speaker_seat: seat, ends_at_ms },
    })
    if (seat === 4) ask(round % 2 === 0 ? { skip_speech: {} } : { nominate: { target_seat: round + 4 } })
  }
  frame("out", { heartbeat: { timestamp: round === 4 ? -1 : 1_800_000_000_000 + round } })
  frame("in", {
    phase_change: {
      phase: "GAME_PHASE_VOTING",
      round_number: round,
      ballot_step: round === 2 ? "BALLOT_STEP_TIEBREAK" : "BALLOT_STEP_OPEN",
      tiebreak_candidates: round === 2 ? [5, -1, 300] : [],
    },
  })
  ask({ vote: { candidate_seat: round === 3 ? -1 : round + 4 } })
  ask({ note: { sealed: Buffer.from([0, 255, round, 128]), weight: round / 3 } })
}
frame("in", { request_id: request, error: { code: "late" } })
frame("in", { request_id: request, error: { code: "late", detail: "" } })
frame("in", { game_end: { winner: "ROLE_CITIZEN", survivors: [1, 2, 9] } })
writeFileSync(at("frames.jsonl"), `${lines.join("\n")}\n`)
console.log(`${lines.length} frames`)
