// Описание служб живого сервера через reflection: файлы собираются по именам зависимостей, каждый один раз.
import protobuf from "protobufjs"
import descriptor from "protobufjs/ext/descriptor.js"
import { grpcDialog, GrpcFailure, type GrpcTarget } from "./grpc-client.js"

export const REFLECTION_LIMITS = { files: 512, bytes: 4 * 1024 * 1024, deadlineMs: 30_000 } as const
const VERSIONS = ["v1", "v1alpha"] as const
/** Службы самого сервера: ни reflection, ни проверку готовности описывать незачем, вторая встроена. */
const OWN = /^grpc\.(?:reflection\..+|health\.v1\.Health)$/u

const schema = protobuf.Root.fromJSON({
  nested: {
    Request: {
      oneofs: { ask: { oneof: ["fileByFilename", "fileContainingSymbol", "listServices"] } },
      fields: {
        fileByFilename: { type: "string", id: 3 },
        fileContainingSymbol: { type: "string", id: 4 },
        listServices: { type: "string", id: 7 },
      },
    },
    Files: { fields: { fileDescriptorProto: { rule: "repeated", type: "bytes", id: 1 } } },
    Service: { fields: { name: { type: "string", id: 1 } } },
    Services: { fields: { service: { rule: "repeated", type: "Service", id: 1 } } },
    Failure: { fields: { errorCode: { type: "int32", id: 1 }, errorMessage: { type: "string", id: 2 } } },
    Response: {
      fields: {
        files: { type: "Files", id: 4 },
        services: { type: "Services", id: 6 },
        failure: { type: "Failure", id: 7 },
      },
    },
  },
})
const Request = schema.lookupType("Request")
const Response = schema.lookupType("Response")
type Answer = Readonly<{
  files?: Readonly<{ fileDescriptorProto: readonly Uint8Array[] }>
  services?: Readonly<{ service: readonly { name: string }[] }>
  failure?: Readonly<{ errorCode: number; errorMessage: string }>
}>
type FileHead = Readonly<{ name: string; dependency: readonly string[] }>

/** Набор описаний как его пишет `protoc --include_imports`: зависимости раньше тех, кому они нужны. */
export function descriptorSet(files: ReadonlyMap<string, Readonly<{ bytes: Uint8Array; needs: readonly string[] }>>) {
  const ordered = new Set<string>()
  const place = (name: string, chain: readonly string[]) => {
    if (ordered.has(name) || chain.includes(name)) return
    for (const need of files.get(name)?.needs ?? []) place(need, [...chain, name])
    ordered.add(name)
  }
  for (const name of [...files.keys()].toSorted()) place(name, [])
  const writer = protobuf.Writer.create()
  for (const name of ordered) writer.uint32((1 << 3) | 2).bytes(files.get(name)!.bytes)
  return writer.finish()
}

/** Описание названных служб (без имён — всех, кроме служебных) одним набором. */
export async function reflect(
  target: GrpcTarget,
  names: readonly string[],
): Promise<Readonly<{ services: readonly string[]; set: Uint8Array }>> {
  const read = (version: (typeof VERSIONS)[number]) =>
    grpcDialog(
      target,
      `/grpc.reflection.${version}.ServerReflection/ServerReflectionInfo`,
      { deadlineMs: REFLECTION_LIMITS.deadlineMs, limitBytes: REFLECTION_LIMITS.bytes },
      async ({ ask }) => {
        const answer = async (what: Readonly<Record<string, string>>): Promise<Answer> => {
          const got = Response.toObject(
            Response.decode(await ask(Request.encode(Request.create(what)).finish())),
          ) as Answer
          if (got.failure !== undefined)
            throw new GrpcFailure("NOT_FOUND", `${Object.values(what)[0]}: ${got.failure.errorMessage}`, true)
          return got
        }
        const listed = ((await answer({ listServices: "*" })).services?.service ?? []).map(({ name }) => name)
        const services = names.length > 0 ? names : listed.filter((name) => !OWN.test(name))
        const unknown = services.find((name) => !listed.includes(name))
        if (unknown !== undefined)
          throw new GrpcFailure("NOT_FOUND", `the server has no service ${unknown}; it has ${listed.join(", ")}`, true)
        const files = new Map<string, { bytes: Uint8Array; needs: readonly string[] }>()
        const add = async (what: Readonly<Record<string, string>>) => {
          for (const bytes of (await answer(what)).files?.fileDescriptorProto ?? []) {
            const { name, dependency = [] } = descriptor.FileDescriptorProto.decode(bytes) as unknown as FileHead
            files.set(name, { bytes, needs: dependency })
          }
          if (files.size > REFLECTION_LIMITS.files)
            throw new GrpcFailure(
              "RESOURCE_EXHAUSTED",
              `the services need more than ${REFLECTION_LIMITS.files} files`,
              true,
            )
        }
        for (const service of services) await add({ fileContainingSymbol: service })
        const asked = new Set<string>()
        for (;;) {
          const missing = [...files.values()].flatMap(({ needs }) => needs).find((name) => !files.has(name))
          if (missing === undefined) break
          if (asked.has(missing))
            throw new GrpcFailure("NOT_FOUND", `the server does not give the file ${missing}`, true)
          asked.add(missing)
          await add({ fileByFilename: missing })
        }
        return { services, set: descriptorSet(files) }
      },
    )
  try {
    return await read("v1")
  } catch (error) {
    if (error instanceof GrpcFailure && error.code === "UNIMPLEMENTED") return read("v1alpha")
    throw error
  }
}
