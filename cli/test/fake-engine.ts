// Поддельный `capacitylab-engine` для тестов офлайн-раннера Enterprise (local-runner, enterprise-cli).
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Образец summary/2, который пишет Go-тест сводки движка.
const sampleSummary = new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url)
  .pathname

/**
 * A fake `capacitylab-engine`: records argv, env and the files it got, prints snapshots, writes the summary.
 * `summaryPatch` replaces top-level fields of the sample summary (a search, the `otlp` block). `blood` answers
 * `capabilities` and writes the debug journal, as the Blood engine does.
 */
export function writeFakeEngine(
  dir: string,
  mode: "complete" | "wait-for-sigterm" | "ignore-sigterm" | "abort" | "no-summary" | "truncated-summary",
  summaryPatch: Readonly<Record<string, unknown>> = {},
  blood: Readonly<{ capabilities?: readonly string[]; journal?: string; failures?: string }> = {},
): string {
  const capturePath = join(dir, "capture.json")
  const path = join(dir, "fake-engine.mjs")
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { readFileSync, statSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "capabilities") { console.log(JSON.stringify({ capabilities: ${JSON.stringify(blood.capabilities ?? [])} })); process.exit(0); }
const flag = (name) => argv[argv.indexOf(name) + 1];
const planPath = flag("--plan"), secretsPath = flag(argv.includes("--send-secrets") ? "--send-secrets" : "--secrets"), summaryPath = flag("--summary");
const summary = { ...JSON.parse(readFileSync(${JSON.stringify(sampleSummary)}, "utf8")), ...${JSON.stringify(summaryPatch)} };
const snap = (s, stopping) => console.log(JSON.stringify({ schema: "capacitylab.progress/2", elapsed_s: s, iterations: s * 10, in_flight: 1, sent: s * 10, failed: 0, p99_ms: 50, ...(stopping ? { stopping: true } : {}) }));
const result = (outcome, reason) => console.log(JSON.stringify({ schema: "capacitylab.offline-result/1", run_id: flag("--run-id"), outcome, ...(reason ? { reason } : {}) }));
const mode = ${JSON.stringify(mode)};
// Обработчик сигнала — до capture.json: по нему тест считает движок запущенным и сразу шлёт SIGTERM.
if (mode === "wait-for-sigterm") process.on("SIGTERM", () => { snap(2, true); writeFileSync(summaryPath, JSON.stringify(summary)); result("stopped", "stopped"); process.exit(0); });
if (mode === "ignore-sigterm") process.on("SIGTERM", () => console.error("engine: still stopping"));
writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv, env: process.env, planPath, secretsPath,
  planMode: statSync(planPath).mode & 0o777, secretsMode: statSync(secretsPath).mode & 0o777,
  plan: JSON.parse(readFileSync(planPath, "utf8")), secrets: JSON.parse(readFileSync(secretsPath, "utf8")),
}));
if (argv.includes("--debug-journal")) writeFileSync(flag("--debug-journal"), ${JSON.stringify(blood.journal ?? "")}, { flag: "wx", mode: 0o600 });
if (argv.includes("--failures")) writeFileSync(flag("--failures"), ${JSON.stringify(blood.failures ?? "")}, { mode: 0o600 });
console.error("engine: started");
snap(1);
if (mode === "wait-for-sigterm" || mode === "ignore-sigterm") {
  setInterval(() => {}, 1000);
} else if (mode === "abort") {
  writeFileSync(summaryPath, JSON.stringify(summary)); result("aborted", "setup failed: http_error at login"); process.exit(1);
} else if (mode === "truncated-summary") {
  writeFileSync(summaryPath, JSON.stringify(summary).slice(0, 200)); process.exit(137);
} else if (mode === "no-summary") {
  console.error("engine: plan: bad schema"); process.exit(2);
} else {
  snap(2); writeFileSync(summaryPath, JSON.stringify(summary)); result("completed"); process.exit(0);
}
`,
  )
  chmodSync(path, 0o755)
  return path
}
