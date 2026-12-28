import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const PROTO = new URL("../../generator/engine/testdata/protobuf/table.v1.proto", import.meta.url).pathname
const target = "{$sourceDescriptions.target.url}"

/** The game of the design (openspec/changes/websocket-rooms/design.md): ten seats, a lobby by seat 0, a protobuf session. */
export const GAME = `arazzo: "1.1.0"
info: {title: "Table", version: "1"}
sourceDescriptions:
  - {name: "target", url: "./openapi.yaml", type: "openapi"}
workflows:
  - workflowId: game
    summary: "One game"
    inputs: {type: object, properties: {user: {type: object}}}
    steps:
      - stepId: login
        operationPath: "${target}#/paths/~1auth~1test-login/post"
        requestBody: {contentType: application/json, payload: {user_id: "$inputs.user#/id"}}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {token: "$response.body#/access_token"}
      - stepId: create
        x-capacitylab-room: {seats: [0]}
        operationPath: "${target}#/paths/~1api~1lobbies/post"
        requestBody: {contentType: application/json, payload: {name: "cl-{$room.id}"}}
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {lobby: "$response.body#/id"}
      - stepId: join
        x-capacitylab-room: {seats: ["1-9"]}
        operationPath: "${target}#/paths/~1api~1lobbies~1{id}~1join/post"
        parameters:
          - {name: id, in: path, value: "$room.steps.create.outputs.lobby"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: play
        operationPath: "${target}#/paths/~1ws/get"
        successCriteria: [{condition: "$statusCode == 101"}]
        x-capacitylab-websocket:
          subprotocol: [bearer, "$steps.login.outputs.token"]
          codec: {protobuf: {schema: table, send: table.v1.ClientMessage, receive: table.v1.ServerMessage}}
          heartbeat: {every: 5s, send: {heartbeat: {timestamp: 0}}}
          tally:
            errors: {pointer: /error, present: true}
          capture:
            - when: {pointer: /role_assignment, present: true}
              set: {my_seat: /role_assignment/seat_number, role: /role_assignment/role}
          answer:
            - when:
                - {pointer: /phase_change/phase, equals: GAME_PHASE_SPEAKING}
                - {pointer: /phase_change/current_speaker_seat, equals: "$session.my_seat"}
              after: 2s-6s
              send: {nominate: {target_seat: {random: {min: 1, max: 10}}}}
              reply: {pointer: /request_ack, present: true}
              timeout: 2s
          messages:
            - send: {request_id: 1, join_lobby: {lobby_id: "$room.steps.create.outputs.lobby"}}
              reply: {pointer: /request_id, equals: 1}
            - barrier: seated
              timeout: 60s
            - send: {request_id: 2, start_game: {without_host: true}}
              seats: [0]
            - expect: {pointer: /game_end, present: true}
              timeout: 20m
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 0.05}
  mix: {game: 1}
  objective: {kind: none}
  rooms: {game: {size: 10}}
  units:
    game: {one: game, many: games}
  inputs:
    game:
      user: {kind: row, data: users, order: sequential}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`

/** A LOAD/ folder with the game, `edit` changing its Arazzo text, and `rows` users. */
export function roomsFolder(edit: (arazzo: string) => string = (text) => text, rows = 200, column = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-rooms-"))
  mkdirSync(join(dir, "data"))
  copyFileSync(PROTO, join(dir, "data", "table.v1.proto"))
  writeFileSync(
    join(dir, "data", "users.csv"),
    [
      column === "" ? "id" : "id,seat",
      ...Array.from({ length: rows }, (_, index) => `u${index}${column && `,${column}`}`),
    ].join("\n") + "\n",
  )
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "game.example.com"
arazzo: "game.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
data:
  users: data/users.csv
  table: data/table.v1.proto
---
Rooms fixture.
`,
  )
  writeFileSync(join(dir, "game.arazzo.yaml"), edit(GAME))
  return dir
}
