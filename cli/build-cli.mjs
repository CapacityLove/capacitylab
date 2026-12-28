// Builds the CLI as it is distributed: one minified file and a package.json without dependencies,
// in dist/package/. The engine (generator/), tests and sources are not in it.
//
//   bun cli/build-cli.mjs                          the package alone
//   bun cli/build-cli.mjs --binaries <dir>         and a program for every system, with SHA256SUMS and latest.json
//   bun cli/build-cli.mjs --binary <target> <file> and one program (cli/Dockerfile)
// CLI_COMMIT names the commit `version --json` prints. Apple and Microsoft do not sign the programs.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { strangeStarts } from "./public-bundle.ts";

const CLI_SHEBANG = `#!/bin/sh\n':' //; exec bun --no-env-file --config=/dev/null "$0" "$@"\n`;

const out = new URL("./dist/package/", import.meta.url).pathname;
rmSync(new URL("./dist/", import.meta.url).pathname, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const built = await Bun.build({
  entrypoints: [new URL("./cli.ts", import.meta.url).pathname],
  target: "bun",
  minify: true,
  // The list of modules in the bundle, read below; the map itself is not shipped.
  sourcemap: "external",
  outdir: out,
  naming: "capacitylab-load.js",
  define: { CAPACITYLAB_CLI_COMMIT: JSON.stringify(process.env.CLI_COMMIT ?? "") },
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}
const file = `${out}capacitylab-load.js`;
const code = readFileSync(file, "utf8").replace(/^#!.*\n/u, "");
const map = `${file}.map`;
const leaked = strangeStarts(code, JSON.parse(readFileSync(map, "utf8")));
rmSync(map);
if (leaked.length > 0) {
  console.error(`the CLI bundle starts programs it should not: ${leaked.join(", ")}`);
  process.exit(1);
}
// Bun reads .env from the current folder by default, so a .env planted in a repository could point
// CAPACITYLAB_API_URL elsewhere and take the key (#272); the preload of a planted bunfig.toml
// would run before the CLI asks anything (6.32) and see the key. The first two lines start Bun without either:
// sh runs line 2 (`:` and exec), Bun reads it as a string and a comment. `env -S` would be shorter, but
// BusyBox env (Alpine CI images) has no -S.
writeFileSync(file, `${CLI_SHEBANG}${code}`);
chmodSync(file, 0o755);
const { name, version, license } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
writeFileSync(
  `${out}package.json`,
  `${JSON.stringify({ name, version, license, type: "module", bin: { [name]: "./capacitylab-load.js" }, files: ["capacitylab-load.js"] }, null, 2)}\n`,
);
console.log(`${name} ${version} -> ${out}`);

// x64 is Bun's "baseline" build: the usual one does not start on a CPU without AVX2.
const TARGETS = {
  "linux-x64": { bun: "bun-linux-x64-baseline", os: "linux", arch: "x64", libc: "glibc" },
  "linux-arm64": { bun: "bun-linux-arm64", os: "linux", arch: "arm64", libc: "glibc" },
  "linux-x64-musl": { bun: "bun-linux-x64-baseline-musl", os: "linux", arch: "x64", libc: "musl" },
  "linux-arm64-musl": { bun: "bun-linux-arm64-musl", os: "linux", arch: "arm64", libc: "musl" },
  "macos-x64": { bun: "bun-darwin-x64-baseline", os: "macos", arch: "x64" },
  "macos-arm64": { bun: "bun-darwin-arm64", os: "macos", arch: "arm64" },
  "windows-x64": { bun: "bun-windows-x64-baseline", os: "windows", arch: "x64" },
};
const SIZE_MAX = 120 * 1024 * 1024;

/** The checked bundle above and Bun in one file; like the script, it reads no .env and no bunfig.toml of the folder. */
async function compile(target, outfile) {
  const result = await Bun.build({
    entrypoints: [file],
    target: "bun",
    compile: { target: TARGETS[target].bun, outfile, autoloadDotenv: false, autoloadBunfig: false },
  });
  if (result.success) return;
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "--binary") {
  const [target, outfile] = rest;
  if (TARGETS[target] === undefined || outfile === undefined) {
    console.error(`usage: --binary <${Object.keys(TARGETS).join("|")}> <file>`);
    process.exit(2);
  }
  await compile(target, outfile);
}
if (mode === "--binaries") {
  const dir = rest[0];
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const [target, { os, arch, libc }] of Object.entries(TARGETS)) {
    const program = `${name}-${version}-${target}${os === "windows" ? ".exe" : ""}`;
    await compile(target, `${dir}/${program}`);
    const bytes = readFileSync(`${dir}/${program}`);
    if (bytes.length > SIZE_MAX) throw new Error(`${program} is ${bytes.length} bytes, more than ${SIZE_MAX}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.push({ os, arch, libc, url: `https://capacitylab.dev/cli/${version}/${program}`, sha256, size: bytes.length });
    console.log(`${program} ${(bytes.length / 1024 / 1024).toFixed(0)} MB`);
  }
  const sums = files.map(({ url, sha256 }) => `${sha256}  ${url.split("/").at(-1)}\n`);
  writeFileSync(`${dir}/${name}-${version}.SHA256SUMS`, sums.join(""));
  writeFileSync(`${dir}/latest.json`, `${JSON.stringify({ version, files }, null, 2)}\n`);
}
