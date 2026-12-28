import { execFileSync } from "node:child_process"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

// Рукописные скрипты кабинета не проходят через сборку и typecheck: синтаксическая ошибка
// (так было с двойным `const close` в cabinet.js) молча отключает весь файл в браузере.
// Собранный charts.js и vendor/ не проверяем — их пишет сборщик.
const handwritten = readdirSync("public").filter((name) => name.endsWith(".js") && name !== "charts.js")

it.each(handwritten)("public/%s разбирается без синтаксических ошибок", (name) => {
  expect(() => execFileSync(process.execPath, ["--check", join("public", name)], { stdio: "pipe" })).not.toThrow()
})
