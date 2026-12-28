// Список машин для `run --hosts` и команды `--dry-run`. Сам прогон через sshd — oracle/dist/check.py ssh_hosts движка.
import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { targetPlaces } from "../../shared/target-urls.js"
import { parseHosts, sshCommands } from "../ssh-launcher.js"

const refusal = (text: string) => {
  const read = parseHosts(text)
  return Result.isFailure(read) ? read.failure : "accepted"
}

describe("--hosts", () => {
  it("reads host, weight and secrets file, skips comments", () => {
    const read = parseHosts("# mine\nload@gen-1  1  /etc/loadgen/secrets.json\n\ngen-2 2 # big\n10.0.0.7\n")
    expect(Result.getOrThrow(read)).toEqual([
      { host: "load@gen-1", weight: 1, secrets: "/etc/loadgen/secrets.json" },
      { host: "gen-2", weight: 2 },
      { host: "10.0.0.7", weight: 1 },
    ])
  })

  it("refuses what ssh would read as a flag, a repeated machine and a bad line", () => {
    for (const name of ["-oProxyCommand=id", "a@-oProxyCommand=id", "gen;id", "gen$(id)", "a@b@c", "ssh://gen"])
      expect(refusal(name)).toContain("is not a machine for ssh")
    expect(refusal("gen-1\nroot@GEN-1")).toContain("line 2: gen-1 is listed twice")
    expect(refusal("gen-1 0")).toContain("from 1 to 100")
    expect(refusal("gen-1 /etc/secrets.json")).toContain("from 1 to 100")
    expect(refusal("gen-1 1 secrets.json")).toContain("full path")
    expect(refusal("# nobody")).toContain("names no machine")
  })

  it("the commands are the same for any machine and hold no values", () => {
    const [one, two] = ["gen-1", "gen-2"].map((host) => sshCommands([{ host, weight: 1, secrets: "/etc/mine.json" }]))
    expect(two).toEqual(one!.map((line) => line.replace("-- gen-1 ", "-- gen-2 ")))
    expect(one!.join("\n")).not.toContain("/etc/mine.json")
    for (const line of one!) expect(line).toStartWith("ssh -T -o BatchMode=yes ")
    expect(one!.join("\n")).not.toContain("StrictHostKeyChecking")
  })

  it("the machines may send to the targets only", () => {
    const targets = {
      a: "https://shop.corp/api",
      b: "http://10.0.0.5:8080",
      c: "wss://shop.corp/ws",
      d: "grpc://rpc:50051",
    }
    expect(targetPlaces({ targets })).toEqual(["shop.corp:443", "10.0.0.5:8080", "rpc:50051"])
  })
})
