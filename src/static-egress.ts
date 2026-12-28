// Постоянные адреса выхода ключей со static_egress: список — в настройке (STATIC_EGRESS_IPS), Fly его только подтверждает.
import { Schema } from "effect"
import { STATIC_EGRESS_MAX_CONNECTIONS } from "../shared/admission"

const Addresses = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ ipv4: Schema.Array(Schema.String), ipv6: Schema.Array(Schema.String) })),
)

export type StaticEgress = {
  readonly region: string
  readonly ipv4: ReadonlyArray<string>
  readonly ipv6: ReadonlyArray<string>
  /** Соединений к одному адресу цели со всех адресов региона. */
  readonly max_connections: number
}

/** Регионы, где у приложения статического egress есть свой IP (STATIC_EGRESS_REGIONS); регион агента — не Fly, его нет. */
export const staticEgressRegionsOf = (env: Pick<Env, "STATIC_EGRESS_REGIONS" | "AGENT_REGIONS">): string[] => {
  const agents = (env.AGENT_REGIONS ?? "").split(",").map((code) => code.trim())
  return (env.STATIC_EGRESS_REGIONS ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code !== "" && !agents.includes(code))
}

/**
 * Адреса по регионам. Предел — на адрес выхода, а не на машину: у машин приложения адрес общий. Цель отвечает по одному
 * семейству, поэтому считается то, где адресов меньше. Регион без записанных адресов в список не входит.
 */
export function staticEgressOf(
  env: Pick<Env, "STATIC_EGRESS_REGIONS" | "AGENT_REGIONS"> & { readonly STATIC_EGRESS_IPS?: string },
): StaticEgress[] {
  const known = Schema.decodeUnknownSync(Addresses)(env.STATIC_EGRESS_IPS || "{}")
  return staticEgressRegionsOf(env).flatMap((region) => {
    const own = known[region]
    const counts = [own?.ipv4.length ?? 0, own?.ipv6.length ?? 0].filter((n) => n > 0)
    return own === undefined || counts.length === 0
      ? []
      : [{ region, ...own, max_connections: Math.min(...counts) * STATIC_EGRESS_MAX_CONNECTIONS }]
  })
}

/** Адрес выхода приложения, как его называет Fly. */
export type FlyEgressIp = { readonly ip: string; readonly region: string }

/** Канонический вид: у IPv6 одно и то же пишут по-разному. */
const sameAddress = (ip: string) => (ip.includes(":") ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip)

const CHECK_MINUTE = 6 * 60

/**
 * Раз в сутки (06:00 UTC) сверяет настройку с Fly: расхождение — запись оператору, сам список не меняется: клиенты внесли
 * его в свои экраны. Ответ — сколько адресов разошлось.
 */
export async function checkStaticEgress(
  env: Parameters<typeof staticEgressOf>[0],
  list: () => Promise<ReadonlyArray<FlyEgressIp>>,
  now: number,
): Promise<number> {
  if (Math.floor(now / 60_000) % 1440 !== CHECK_MINUTE || staticEgressRegionsOf(env).length === 0) return 0
  const written = staticEgressOf(env).flatMap(({ region, ipv4, ipv6 }) =>
    [...ipv4, ...ipv6].map((ip) => `${region} ${sameAddress(ip)}`),
  )
  const actual = (await list()).map(({ ip, region }) => `${region} ${sameAddress(ip)}`)
  const gone = written.filter((row) => !actual.includes(row))
  const unlisted = actual.filter((row) => !written.includes(row))
  if (gone.length + unlisted.length > 0) console.log(JSON.stringify({ event: "static_egress_differs", gone, unlisted }))
  return gone.length + unlisted.length
}
