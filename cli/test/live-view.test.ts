// The live view of a followed run (report.console-live).
import { describe, expect, test } from "bun:test"
import type { LiveProgress } from "../../shared/analysis/progress.js"
import { blockLines, cut, type LiveInput, liveModeOf, type LivePlan, livePrinter } from "../live-view.js"

const plan: LivePlan = {
  profile: "peak",
  seconds: 600,
  stages: [
    { id: "ramp", from: 0, seconds: 60, startRate: 0, rate: 15_000 },
    { id: "hold", from: 60, seconds: 540, startRate: 15_000, rate: 15_000 },
  ],
}
const operations: LiveProgress["operations"] = [
  { operation: "open-cart", sent: 2_879_616, failed: 576, p95_ms: 96, reasons: { "500": 576 } },
  { operation: "checkout", sent: 2_879_540, failed: 8_926, p95_ms: 402, reasons: { "503": 8_000, timeout: 926 } },
  ...Array.from({ length: 12 }, (_, i) => ({ operation: `step-${i}`, sent: 1000, failed: 0, p95_ms: 10 + i })),
]
const at = (elapsed: number, over: Partial<LiveInput> = {}): LiveInput => ({
  status: "running",
  live: {
    elapsed_s: elapsed,
    in_flight: 2310,
    sent: elapsed * 30_000,
    failed: elapsed * 36,
    iterations: elapsed * 14_998,
    p99_ms: 184,
    operations,
  },
  target: { machines: 8 },
  ...over,
})

/** A screen that knows what the view writes: text, line feed, up, erase below, colors. A narrowed one wraps its lines again. */
class Screen {
  lines: string[] = [""]
  row = 0
  raw = ""
  constructor(public width: number) {}
  write(text: string) {
    this.raw += text
    for (const [part] of text.matchAll(/\u001b\[\d*[A-Za-z]|[^\u001b]/gu)) {
      if (part === "\n") {
        this.row += 1
        this.lines[this.row] ??= ""
      } else if (part === "\r") continue
      else if (part.startsWith("\u001b")) {
        if (part.endsWith("A")) this.row = Math.max(0, this.row - Number(part.slice(2, -1)))
        if (part.endsWith("J")) this.lines = [...this.lines.slice(0, this.row), ""]
      } else this.lines[this.row] += part
    }
  }
  resize(width: number) {
    this.width = width
    this.lines = this.lines.flatMap((line) => line.match(new RegExp(`.{1,${width}}`, "gu")) ?? [""])
    this.row = this.lines.length - 1
  }
}

const onScreen = (width: number) => {
  const screen = new Screen(width)
  let time = 0
  const printer = livePrinter({
    mode: "block",
    plan,
    now: () => time,
    terminal: { write: (text) => screen.write(text), columns: () => screen.width, rows: () => 24 },
  })
  return { screen, printer, wait: (ms: number) => (time += ms) }
}

/** What the log mode prints. */
function logged(play: (printer: ReturnType<typeof livePrinter>, wait: (ms: number) => void) => void): string[] {
  const lines: string[] = []
  const error = console.error
  let time = 0
  console.error = (line: string) => lines.push(line)
  try {
    const printer = livePrinter({ mode: "log", plan, now: () => time })
    play(printer, (ms) => (time += ms))
    printer.close()
  } finally {
    console.error = error
  }
  return lines
}

describe("the live view", () => {
  test("sixty updates leave one block, also after the terminal got narrower", () => {
    const { screen, printer, wait } = onScreen(80)
    try {
      for (let s = 130; s < 192; s++) {
        printer.update(at(s))
        wait(1000)
      }
      const whole = screen.lines.join("\n")
      expect(whole.match(/stage hold/g)).toHaveLength(1)
      expect(whole).toContain("peak  03:11 / 10:00  stage hold  plan 15,000 it/s, now 14,998 it/s")
      expect(whole).toContain("2,310 in flight   p99 184 ms   errors 0.12%   8 machines")
      expect(whole).toMatch(
        /step +requests +errors +p95\n +checkout +2,879,540 +0\.31% +402 ms +503 ×8,000\n +open-cart/,
      )
      expect(whole).toContain("4 more steps")
      screen.resize(60)
      printer.update(at(192))
      expect(screen.lines.join("\n").match(/stage hold/g)).toHaveLength(1)
      expect(screen.lines.every((line) => line.length <= 60)).toBe(true)
    } finally {
      printer.close()
    }
    expect(screen.lines.join("")).toBe("")
  })

  test("another message goes above the block", () => {
    const { screen, printer } = onScreen(80)
    const error = console.error
    console.error = (line: string) => screen.write(`${line}\n`)
    const own = livePrinter({
      mode: "block",
      plan,
      now: () => 0,
      terminal: { write: (text) => screen.write(text), columns: () => 80, rows: () => 24 },
    })
    try {
      own.update(at(100))
      console.error("  warning: network")
      own.update(at(101))
      expect(screen.lines[0]).toBe("  warning: network")
      expect(screen.lines[1]).toContain("peak  01:41")
    } finally {
      own.close()
      printer.close()
      console.error = error
    }
  })

  test("ten minutes in a CI log: 12 lines in the first minute, 9 after, no control characters", () => {
    const lines = logged((printer, wait) => {
      for (let s = 1; s <= 600; s++) {
        printer.update(at(s, { failures: undefined }))
        wait(1000)
      }
    })
    expect(lines).toHaveLength(21)
    expect(lines[0]).toStartWith("  peak  00:05 / 10:00  stage ramp  plan 1,250 it/s")
    expect(lines[12]).toStartWith("  peak  02:00")
    expect(lines.join("")).not.toMatch(/\p{Cc}/u)
  })

  test("no snapshot for five seconds is said, and a stop too", () => {
    const { screen, printer, wait } = onScreen(100)
    printer.update(at(100))
    wait(7000)
    printer.update(at(100, { status: "stopping" }))
    expect(screen.lines[0]).toContain("stopping  no news for 7 s")
    printer.close()
  })

  test("a closed model shows its users and no plan; several machines without iterations show requests", () => {
    const live = { ...at(75).live!, iterations: undefined }
    const [head] = blockLines(
      { plan: { seconds: 600, users: 200 }, live, rate: { perSecond: 840, unit: "req" }, stopping: false },
      200,
    )
    expect(head).toContain("  01:15  200 users  now 840 req/s")
    expect(head).not.toMatch(/plan|10:00/)
  })

  test("a name cannot move the cursor and a wide one does not wrap", () => {
    const live = {
      ...at(5).live!,
      operations: [{ operation: `a\u001b[2J${"корзина購物車".repeat(20)}`, sent: 1, failed: 0 }],
    }
    const lines = blockLines({ plan, live, stopping: false }, 60)
    expect(lines.at(-1)).toContain("a?[2J")
    expect(cut("購物車", 5)).toBe("購物…")
    expect(cut("購物車", 4)).toBe("購…")
  })

  test("NO_COLOR, even empty, TERM=dumb and a pipe switch the block off", () => {
    const flags = { quiet: false, noColor: false }
    expect(liveModeOf(flags, {}, true)).toBe("block")
    expect(liveModeOf(flags, { NO_COLOR: "" }, true)).toBe("log")
    expect(liveModeOf(flags, { TERM: "dumb" }, true)).toBe("log")
    expect(liveModeOf(flags, {}, false)).toBe("log")
    expect(liveModeOf({ ...flags, noColor: true }, {}, true)).toBe("log")
    expect(liveModeOf({ ...flags, quiet: true }, {}, true)).toBe("quiet")
  })
})
