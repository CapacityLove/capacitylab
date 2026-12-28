import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { handle } from "../src/app"
import { likePattern, runQueryOf, searchHref } from "../shared/views/search"
import { eq } from "drizzle-orm"
import { runs, type RunRow } from "../src/db"
import { db, fakeLauncher, issueKey, ORIGIN, runRow, spec, startRun, specPatched, signedIn, linkUser } from "./helpers"

// cabinet-layout, задача 5: поиск /account/runs.

const t0 = 1_800_000_000_000

async function setup(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { max_concurrent_runs: 20 })
  const linked = await linkUser(fake, issued.key_id, `user_${name}`)
  expect(linked.status, JSON.stringify(linked.body)).toBe(200)
  const cookie = await signedIn(name)
  const page = async (path: string, headers: Record<string, string> = {}, extraCookie = "") => {
    const res = await handle(
      new Request(`${ORIGIN}${path}`, {
        headers: { cookie: `${cookie}${extraCookie}`, "accept-language": "ru", ...headers },
      }),
      env,
      fake,
      t0 + 2_000,
      fake.prove,
    )
    return { res, body: await res.text() }
  }
  /** Прогон с тегами и заголовком; статус выставляется прямо в D1. */
  const run = async (tags: string[], title: string | null, status: RunRow["status"] = "done") => {
    const started = await startRun(
      fake,
      issued.key,
      `s-${Math.random()}`,
      { ...spec({ smoke: true }), tags },
      t0 - 10_000,
    )
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const id = started.body.id as string
    await db
      .update(runs)
      .set({
        status,
        ...(title === null ? {} : { title, spec: await specPatched(id, (spec) => ({ ...spec, title })) }),
      })
      .where(eq(runs.id, id))
    return { id, seq: (await runRow(id))!.seq! }
  }
  return { fake, page, run, ...issued }
}

const labels = (body: string) => [...body.matchAll(/aria-label="(R\d+)"/gu)].map((m) => m[1])

describe("поиск прогонов", () => {
  it("адрес: теги без повторов (до 10), номер из R7 или 7, LIKE экранирует % и _", () => {
    const q = runQueryOf(new URLSearchParams("tag=a&tag=b&tag=a&q=r7"))
    expect(q).toEqual({ tags: ["a", "b"], q: "r7", seq: 7 })
    expect(runQueryOf(new URLSearchParams("q=12")).seq).toBe(12)
    expect(runQueryOf(new URLSearchParams("q=soak")).seq).toBeNull()
    expect(
      runQueryOf(new URLSearchParams(Array.from({ length: 12 }, (_, i) => `tag=t${i}`).join("&"))).tags,
    ).toHaveLength(10)
    expect(searchHref({ tags: ["a", "b"], q: "x y" })).toBe("/account/runs?tag=a&tag=b&q=x+y")
    expect(likePattern("50%_A")).toBe("%50\\%\\_a%")
  })

  it("два тега сужают список; теги ключа с числом прогонов", async () => {
    const { page, run } = await setup("searchone1")
    const r1 = await run(["staging", "checkout", "smoke"], null)
    const r2 = await run(["staging", "checkout", "release"], null)
    const r3 = await run(["staging", "search-api"], null)
    const { res, body } = await page("/account/runs?tag=staging&tag=checkout")
    expect(res.status, body.slice(-600)).toBe(200)
    expect(labels(body)).toEqual([`R${r2.seq}`, `R${r1.seq}`])
    expect(labels(body)).not.toContain(`R${r3.seq}`)
    expect(body).toMatch(/staging <span class="muted">3<\/span>/)
    expect(body).toMatch(/checkout <span class="muted">2<\/span>/)
    // Цен на поиске нет.
    expect(body).not.toContain("$0.")
    // Предзагрузка по наведению: правило в странице и разрешение в CSP.
    expect(body).toContain(
      '<script type="speculationrules">{"prefetch":[{"where":{"href_matches":"/account/*"},"eagerness":"moderate"}]}</script>',
    )
    expect(res.headers.get("content-security-policy")).toContain("'inline-speculation-rules'")
  })

  it("q по номеру и по заголовку без учёта регистра; чужие прогоны не видны", async () => {
    const { page, run } = await setup("searchtwo2")
    const checkout = await run([], "Checkout release")
    const soak = await run([], "Search soak")
    expect(labels((await page(`/account/runs?q=r${checkout.seq}`)).body)).toEqual([`R${checkout.seq}`])
    expect(labels((await page("/account/runs?q=SOAK")).body)).toEqual([`R${soak.seq}`])
    const other = await setup("searchother2")
    await other.run([], "Checkout release")
    expect(labels((await other.page("/account/runs?q=checkout")).body)).toHaveLength(1)
    expect(labels((await page("/account/runs")).body)).toHaveLength(2)
  })

  it("идущий прогон не выбирается; форма выбора ведёт на сравнение, база — более ранний", async () => {
    const { page, run } = await setup("searchthree3")
    const early = await run([], null)
    const late = await run([], null)
    const going = await run([], null, "running")
    const { body } = await page("/account/runs")
    expect(body).toMatch(new RegExp(`value="${going.id}"[^>]*disabled`))
    expect(body).not.toMatch(new RegExp(`value="${late.id}"[^>]*disabled`))
    expect(body).toContain('action="/account/compare"')
    // Порядок в адресе не важен: база — более ранний прогон.
    const compared = await page(`/account/compare?run=${late.id}&run=${early.id}`)
    expect(compared.res.status).toBe(200)
    const baseAt = compared.body.indexOf(`R${early.seq}`)
    expect(baseAt).toBeGreaterThan(-1)
  })

  it("ETag: 304 на тот же ответ, меняется с cookie отображения и с новым прогоном; Vary: Cookie", async () => {
    const { page, run } = await setup("searchfour4")
    await run(["a"], null)
    const first = await page("/account/runs")
    const etag = first.res.headers.get("etag")!
    expect(first.res.headers.get("vary")).toBe("Cookie")
    expect(first.res.headers.get("cache-control")).toBe("private, no-cache")
    expect((await page("/account/runs", { "if-none-match": etag })).res.status).toBe(304)
    const dark = await page("/account/runs", { "if-none-match": etag }, "; theme=dark")
    expect(dark.res.status).toBe(200)
    expect(dark.res.headers.get("etag")).not.toBe(etag)
    await run(["b"], null)
    expect((await page("/account/runs", { "if-none-match": etag })).res.status).toBe(200)
  })
})
