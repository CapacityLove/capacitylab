import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, FileSystem, Result } from "effect"
import { Argument, Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { GrpcFailure, type GrpcTarget } from "../grpc-client.js"
import { isGrpcOwnHeader } from "../../shared/program/grpc.js"
import { addData, endWith } from "../output.js"
import { describeServices, readProtoSchema } from "../protobuf-schema.js"
import { existingFile, repeated, secretsFile, text, usage } from "../run-options.js"
import { resolveSecrets } from "../secrets.js"

const METADATA = /^([a-z0-9][a-z0-9_.-]*)=(.*)$/iu

/** `имя=@СЕКРЕТ` или `имя=значение`: значения для вызова и те из них, которых не должно быть в выводе. */
export function metadataOf(
  raw: readonly string[],
  file: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Result.Result<{ metadata: Record<string, readonly string[]>; hidden: readonly string[] }, string> {
  const metadata: Record<string, string[]> = {}
  const hidden: string[] = []
  for (const one of raw) {
    const [, written, value] = METADATA.exec(one) ?? []
    if (written === undefined || value === undefined)
      return Result.fail("--metadata takes name=@SECRET, the name of an environment variable, or name=value")
    const name = written.toLowerCase()
    if (isGrpcOwnHeader(name)) return Result.fail(`--metadata ${name}: gRPC writes this header itself`)
    if (!value.startsWith("@")) {
      ;(metadata[name] ??= []).push(value)
      continue
    }
    const secret = value.slice(1)
    const found = resolveSecrets({ [secret]: secret }, file, env)
    if (Result.isFailure(found)) return Result.fail(found.failure)
    ;(metadata[name] ??= []).push(found.success[secret]!)
    hidden.push(found.success[secret]!)
  }
  return Result.succeed({ metadata, hidden })
}

const hideIn = (line: string, hidden: readonly string[]) =>
  hidden.reduce((shown, value) => shown.replaceAll(value, "***"), line)

/** Что сделать человеку с отказом сервера. */
function advice({ code, message, answered }: GrpcFailure): string {
  if (code === "UNIMPLEMENTED")
    return "the server has no reflection (neither v1 nor v1alpha): put its .proto files into LOAD/data/proto and name one in README.md `data`"
  if (code === "UNAUTHENTICATED" || code === "PERMISSION_DENIED")
    return `${code}${message === "" ? "" : `: ${message}`}. Reflection needs credentials: --metadata authorization=@TOKEN takes the value from the environment variable TOKEN`
  return `${answered ? "the server answered " : ""}${code}${message === "" ? "" : `: ${message}`}`
}

const describe = Command.make(
  "describe",
  {
    address: Argument.String("url").pipe(
      Argument.withDescription("The server: https://host[:port], or http:// for one without TLS"),
    ),
    services: Argument.String("service").pipe(
      Argument.withDescription("Only these services, by the full name (default: all but reflection and health)"),
      Argument.variadic(),
    ),
    metadata: repeated(
      "metadata",
      "<name=@SECRET>",
      "Metadata of the call; @SECRET is taken from the environment and never printed (repeatable)",
    ),
    authority: text("authority", "<host>", "The :authority of the call instead of the address"),
    caCert: existingFile("cacert", "<path>", "Root CA PEM bundle, trusted on top of the system roots"),
    out: text("out", "<path>", "Save the description there, e.g. LOAD/data/api.binpb"),
    secretsFile,
  },
  Effect.fnUntraced(function* (options) {
    const url = URL.parse(options.address)
    if (url === null || !["http:", "https:"].includes(url.protocol))
      return yield* new UsageError({ message: "grpc describe takes a full URL, e.g. https://api.example.com" })
    const out = options.out
    if (out !== undefined && !/\.(?:binpb|desc|protoset)$/u.test(out))
      return yield* new UsageError({ message: "--out ends in .binpb, .desc or .protoset" })
    const { metadata, hidden } = yield* usage(metadataOf(options.metadata, options.secretsFile, process.env))
    const target: GrpcTarget = {
      origin: url.origin,
      metadata,
      ...(options.authority === undefined ? {} : { authority: options.authority }),
      ...(options.caCert === undefined ? {} : { ca: readFileSync(resolve(options.caCert), "utf8") }),
    }
    const { reflect } = yield* Effect.promise(() => import("../grpc-reflection.js"))
    const got = yield* Effect.promise(() =>
      reflect(target, options.services).catch((error: unknown) => {
        if (error instanceof GrpcFailure) return error
        throw error
      }),
    )
    if (got instanceof GrpcFailure) {
      console.error(`grpc: ${hideIn(advice(got), hidden)}`)
      return yield* endWith({ reason: got.answered ? "no_result" : "target_down" })
    }
    const { services, set } = got
    const schema = yield* usage(readProtoSchema("api.binpb", () => set))
    const described = describeServices(schema.root, services)
    addData({ services: described.services, messages: described.messages })
    for (const { name, methods } of described.services)
      console.log(
        `${name}: ${methods.map((method) => (method.kind === "unary" ? method.name : `${method.name} (${method.kind === "bidi" ? "bidirectional" : method.kind} stream)`)).join(", ")}`,
      )
    const counted = `${described.services.length} service${described.services.length === 1 ? "" : "s"}, ${described.messages} message${described.messages === 1 ? "" : "s"}`
    if (out === undefined) return console.error(`${counted}. Save the description with --out LOAD/data/api.binpb`)
    const fs = yield* FileSystem.FileSystem
    const wrote = yield* Effect.result(fs.writeFile(resolve(out), set))
    if (Result.isFailure(wrote))
      return yield* new UsageError({ message: `could not write ${out}: ${wrote.failure.message}` })
    const inFolder = /(?:^|\/)(data\/[^/]+)$/u.exec(out)?.[1]
    console.error(
      `Saved the description of ${counted} to ${out}.${inFolder === undefined ? "" : ` Add to \`data\` of README.md: api: ${inFolder}`}`,
    )
  }),
).pipe(
  Command.withDescription(
    "Read the services of a live gRPC server through reflection, from this machine, and save them as a schema for LOAD/",
  ),
)

export const grpc = Command.make("grpc").pipe(
  Command.withDescription("What a gRPC server offers"),
  Command.withSubcommands([describe]),
)
