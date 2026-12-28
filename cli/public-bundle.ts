// Which files of the CLI may start a program: a transitive import could bring another one in silently, so the built
// file is checked.

/** The files that may start a program, and nothing else in the bundle may. */
const STARTERS = [
  "open-browser.ts", // login opens its link
  "secret-sources.ts", // --secret-source "cmd:..." asks the user's own vault program
  "prepare-command.ts", // --allow-commands or a yes in the terminal: the programs a LOAD/ folder names (6.32)
  "generate.ts", // generate: the TypeScript compiler of the project, before the file of the user runs (6.34)
  "mcp/call.ts", // mcp serve: this very CLI, one process for a call of a tool (6.21)
  "engine-process.ts", // local run, check --live: the engine
  "git-edits.ts", // local run: git tells whether LOAD/ was edited after its commit
  "ceiling.ts", // local ceiling: the engine against itself
  "ssh-launcher.ts", // local run --hosts: the ssh of the system
  "k8s.ts", // local k8s: the engine makes the key of the run; k8s-result: the user's kubectl
]
/** The files with a Bun.spawn call, one in each; as many calls are left after minification. */
const SPAWNERS = ["open-browser.ts", "secret-sources.ts", "prepare-command.ts", "generate.ts", "mcp/call.ts"]

const CALL = /Bun\.spawn(?:Sync)?\(/gu
/** Other ways to start a program or to load foreign code: they would pass by the count of calls. */
const DETOURS = [
  /\bBun\s*(?:\?\.\s*)?\[/u,
  /\bBun\s*\??\.\s*\$/u,
  /[=(,:]\s*Bun\s*\??\.\s*spawn(?:Sync)?\b(?!\()/u,
  /\}\s*=\s*(?:globalThis\.)?Bun\b(?!\.)/u,
  /["'`]bun:ffi["'`]/u,
  /import\s*\{[^}]*(?:\$|\bspawn)[^}]*\}\s*from\s*["']bun["']/u,
]

/** The source map of the bundle: which files are in it and what they say. */
export type BundleSources = Readonly<{ sources: readonly string[]; sourcesContent: readonly (string | null)[] }>

/** The programs this bundle may start and should not; empty when there are none. */
export function strangeStarts(code: string, { sources, sourcesContent }: BundleSources): string[] {
  const leaks: string[] = []
  sources.forEach((path, index) => {
    const text = sourcesContent[index] ?? ""
    const calls = text.match(CALL)?.length ?? 0
    const detour = DETOURS.some((way) => way.test(text))
    if (calls === 0 && !detour && !/["'](?:node:)?child_process["']|\(\s*`(?:node:)?child_process`/u.test(text)) return
    // A starter lies in cli/ itself: `../../<name>` from the bundle.
    const starter = STARTERS.find((name) => path.replace(/^(?:\.\.?\/)*(?:cli\/)?/u, "") === name)
    if (detour || starter === undefined || calls !== (SPAWNERS.includes(starter) ? 1 : 0))
      leaks.push(`${path} starts programs`)
  })
  const spawns = code.match(/Bun\.spawn(?:Sync)?\b/gu) ?? []
  if (spawns.length !== SPAWNERS.length || !code.includes("xdg-open"))
    leaks.push(`${spawns.length} Bun.spawn calls (allowed: one in each of ${SPAWNERS.join(", ")})`)
  return leaks
}
