import { expect, test } from "bun:test"
import {
  journalText,
  type LogPacket,
  NO_JOURNAL,
  type PartJournal,
  renderTape,
  type RunEvent,
  runJournal,
  withPacket,
} from "../../shared/analysis/run-journal.js"

const T0 = Date.parse("2027-01-12T09:00:03Z")
const packet = (seq: number, events: LogPacket["events"], lines: readonly string[] = []): LogPacket => ({
  part: 9,
  seq,
  events,
  lines,
})
const event = (type: RunEvent["type"], second: number, text = "", more: Partial<RunEvent> = {}) => ({
  type,
  at_ms: T0 + second * 1000,
  text,
  ...more,
})

test("a packet sent twice counts once, and repeats across packets fold", () => {
  const first = withPacket(NO_JOURNAL, packet(1, [event("invalid_seconds", 1, "cpu 97")], ["a"]), 1)
  expect(withPacket(first, packet(1, [event("invalid_seconds", 1, "cpu 97")], ["a"]), 1)).toBe(first)
  const more = withPacket(
    first,
    packet(2, [event("invalid_seconds", 2, "cpu 99", { count: 36, last_ms: T0 + 520_000 })]),
    1,
  )
  expect(more.events).toEqual([event("invalid_seconds", 1, "cpu 97", { count: 37, last_ms: T0 + 520_000 })])
  expect(journalText(runJournal({ id: "r", startedMs: T0 }, [{ part: 0, region: "fra", journal: more }], []), [])).toBe(
    "+00:01  2027-01-12 09:00:04Z  fra #1  unreliable seconds: cpu 97 ×37, last at +08:40\n",
  )
})

test("past 500 events the first 100 and the last 400 stay, with a count between them", () => {
  let stored: PartJournal = NO_JOURNAL
  for (let seq = 1; seq <= 70; seq++)
    stored = withPacket(
      stored,
      packet(
        seq,
        Array.from({ length: 10 }, (_, i) => event("stage_started", seq * 10 + i - 10, `s${seq * 10 + i - 10}`)),
      ),
      1,
    )
  expect(stored.events).toHaveLength(500)
  expect(stored.skipped).toBe(200)
  expect(stored.events[99]!.text).toBe("s99")
  expect(stored.events[100]!.text).toBe("s300")
  expect(stored.events.at(-1)!.text).toBe("s699")
  const journal = runJournal({ id: "r", startedMs: T0 }, [{ part: 0, region: "fra", journal: stored }], [])
  expect(renderTape(journal)).toContain("200 events are left out")
})

test("the megabyte is shared by the machines, and 200 last lines stay whatever their number", () => {
  const long = "2027-01-12T09:00:04Z ".padEnd(2000, "x")
  const feed = (machines: number) => {
    let stored = NO_JOURNAL
    for (let seq = 1; seq <= 50; seq++) stored = withPacket(stored, packet(seq, [], Array(30).fill(long)), machines)
    return stored
  }
  const half = feed(2)
  expect(half.lines.join("\n").length).toBeLessThanOrEqual(512 * 1024)
  expect(half.lines.length + half.dropped).toBe(1500)
  expect(feed(100).lines).toHaveLength(200)
})

test("machines and the service make one list by time; the service fills in what an older engine does not say", () => {
  const journal: PartJournal = {
    ...NO_JOURNAL,
    events: [event("run_started", 0, "engine"), event("run_finished", 9, "stopped")],
    lines: ["2027-01-12T09:00:05Z engine: \u001b[31mstop\nfake", "no time"],
  }
  const machines = [
    { part: 0, region: "fra", journal },
    { part: 1, region: "nrt", journal: NO_JOURNAL },
  ]
  const own: RunEvent[] = [
    event("run_started", -1),
    event("part_lost", 4, "gone", { part: 1, region: "nrt" }),
    event("run_finished", 12, "failed"),
  ]
  const told = runJournal({ id: "r" }, machines, own)
  expect(told.events.map(({ type }) => type)).toEqual(["run_started", "part_lost", "run_finished"])
  expect(told.started_ms).toBe(T0)
  expect(journalText(told, machines).split("\n")).toEqual([
    "+00:00  2027-01-12 09:00:03Z  fra #1  load started: engine",
    "+00:02  2027-01-12 09:00:05Z  fra #1  engine:  [31mstop fake",
    "+00:02  2027-01-12 09:00:05Z  fra #1  no time",
    "+00:04  2027-01-12 09:00:07Z  nrt #2  machine lost: gone",
    "+00:09  2027-01-12 09:00:12Z  fra #1  run finished: stopped",
    "",
  ])
  expect(runJournal({ id: "r", startedMs: T0 }, [], own).events.map(({ type }) => type)).toEqual([
    "run_started",
    "part_lost",
    "run_finished",
  ])
  expect(renderTape(runJournal({ id: "r" }, [], [event("part_lost", 1, "<b>")]))).toContain("&#60;b&#62;")
  expect(renderTape(undefined)).toBe("")
})
