import { expect, it } from "vitest"
import { patchElements } from "../src/ui/sse"

it("ни один конец строки в HTML не начинает своё поле или событие", () => {
  for (const end of ["\n", "\r", "\r\n", "\r\r", "\n\r"]) {
    const event = patchElements(`<h1>a${end}event: other${end}data: x</h1>`)
    expect(event).toMatch(/^event: datastar-patch-elements\n(data: elements [^\r\n]*\n)+\n$/u)
  }
})
