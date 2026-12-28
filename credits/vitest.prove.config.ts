import { defineConfig } from "vitest/config"

// The proofs of the credits model and the search of every sequence of its commands (`bun run prove`): minutes, so not in
// `check:fast`. CI runs them in their own job when the model changes; each file runs in its own worker, side by side.
export default defineConfig({
  test: {
    name: "prove",
    include: ["credits/prove/**/*.test.ts", "credits/test/**/*.verify.test.ts"],
    testTimeout: 900_000,
  },
})
