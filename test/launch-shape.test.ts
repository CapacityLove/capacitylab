import { describe, expect, it } from "vitest"
import { launchShape } from "../src/run-launch"

describe("launch_shape (замер для тёплого пула)", () => {
  it("называет регион, размер, маршрут и исход каждой части", () => {
    const shape = launchShape(
      "run1",
      [
        { region: "fra", guest: { cpus: 1 } },
        { region: "mow", guest: { cpus: 2 } },
      ],
      [{ kind: "started" }, { kind: "unknown" }],
      ["mow"],
      false,
    )
    expect(shape).toEqual({
      event: "launch_shape",
      run_id: "run1",
      parts: 2,
      items: [
        { region: "fra", size: "1x", route: "fly", outcome: "started" },
        { region: "mow", size: "2x", route: "agent", outcome: "unknown" },
      ],
    })
  })

  it("static egress — свой маршрут, секретов и токенов в событии нет", () => {
    const shape = launchShape("run2", [{ region: "fra", guest: { cpus: 4 } }], [{ kind: "refused" }], [], true)
    expect(shape.items).toEqual([{ region: "fra", size: "4x", route: "static", outcome: "refused" }])
    expect(JSON.stringify(shape)).not.toMatch(/token|secret|cl_/i)
  })
})
