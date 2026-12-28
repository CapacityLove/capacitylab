#!/usr/bin/env bun
// Completion runs at every Tab, so it does not load the commands.
if (process.argv[2] === "__complete") {
  const { completeNames } = await import("./complete-names.js")
  for (const name of completeNames(process.argv[3] ?? "", process.argv.slice(4))) console.log(name)
  process.exit(0)
}
const { main } = await import("./main.js")
main()

export {}
