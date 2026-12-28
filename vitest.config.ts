import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vitest/config"

// Tests under test/ run in two Vitest projects. Files that import the Workers
// runtime (cloudflare:test / cloudflare:workers), or test/helpers.ts which does, need Miniflare/workerd; pure
// unit tests (analytics, reports, views, parser helpers) run much faster in
// ordinary Node workers and must not pay a workerd startup per file.
const testDir = join(dirname(fileURLToPath(import.meta.url)), "test")
const files = readdirSync(testDir)
  .filter((name) => /\.test\.tsx?$/.test(name))
  .sort()
const workers: string[] = []
const node: string[] = []
for (const name of files) {
  const source = readFileSync(join(testDir, name), "utf8")
  ;(/cloudflare:(test|workers)|from "\.\/helpers"/.test(source) ? workers : node).push(`test/${name}`)
}

const externalizeEcharts = {
  name: "externalize-echarts",
  enforce: "post" as const,
  config: (config: { test?: { server?: { deps?: { inline?: unknown; external?: unknown } } } }) => {
    config.test!.server!.deps!.inline = [
      /^(?!.*\/node_modules\/(echarts|zrender|drizzle-orm|@swaggerexpert|apg-lite|padvinder|better-auth|@better-auth|@better-fetch|better-call|kysely|nanostores|defu|zod|jose|@noble|effect)\/)/,
    ]
    config.test!.server!.deps!.external = [
      /\/node_modules\/(echarts|zrender|drizzle-orm|@swaggerexpert|apg-lite|padvinder|better-auth|@better-auth|@better-fetch|better-call|kysely|nanostores|defu|zod|jose|@noble|effect)\//,
    ]
  },
}

export default defineConfig(async () => ({
  test: {
    projects: [
      {
        plugins: [
          // ECharts (~600 модулей) и drizzle-orm не инлайним: снимок модулей, который пул шлёт новому воркеру одним
          // сообщением WebSocket (fetchWarmModules), с ними превышает предел workerd («Message is too large»).
          // Workerd грузит их с диска. drizzle-orm добавлен, когда main встал у самого порога (invite-hosts-prod); разбор
          // JSONPath — когда Worker стал проверять программу плана полной схемой (#769); Better Auth — со входом на ней;
          // effect — с полями новых возможностей плана и сводки.
          externalizeEcharts,
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
                ADMIN_TOKEN: "test-operator-token",
                FLY_API_TOKEN: "unused-in-tests",
                AUTH_SECRET: "test-auth-secret-0123456789abcdef0123456789abcdef",
                GOOGLE_CLIENT_SECRET: "test-google-secret",
                GITHUB_CLIENT_ID: "test-github-client",
                GITHUB_CLIENT_SECRET: "test-github-secret",
                // Один адрес на всё, как в test/helpers.ts; два адреса проверяет test/origins.test.ts.
                API_ORIGIN: "https://edge.test",
                APP_ORIGIN: "https://edge.test",
                FLY_STATIC_API_TOKEN: "unused-in-tests",
                AGENT_TOKEN: "test-agent-token",
                AGENT_REGIONS: "mow",
              },
            },
          }),
        ],
        // A test of several whole runs takes 3 s here and more than the default 5 s on a busy CI machine.
        test: { name: "workers", include: workers, setupFiles: ["./test/apply-migrations.ts"], testTimeout: 20_000 },
      },
      {
        test: { name: "node", include: node },
      },
      {
        // The credits model (credits/): stories and port scenarios, in Node. Its proofs and the search of every sequence
        // of commands (*.verify.test.ts, minutes) are `bun run prove`.
        test: {
          name: "credits",
          include: ["credits/test/**/*.test.ts"],
          exclude: ["credits/test/**/*.verify.test.ts"],
          testTimeout: 120_000,
        },
      },
    ],
  },
}))
