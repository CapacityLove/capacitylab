// Пределы кодов входа. Считаются до выпуска кода; счётчик недоступен — кода нет.
import { sql } from "drizzle-orm"
import { authCodeLimits, type Db } from "../db"
import { sha256Hex } from "../http"
import type { SignInEmail } from "./email"

const HOUR = 3_600_000
const DAY = 24 * HOUR

const PER_EMAIL_HOUR = 5
const PER_IP_DAY = 20
/** Ниже суточной квоты Cloudflare Email Sending (200): поднимут квоту — поднять и его. */
const PER_SERVICE_DAY = 180

/** IPv6 считается сетью /64: один человек получает её целиком. */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip
  const [head = "", tail] = ip.toLowerCase().split("::")
  const left = head === "" ? [] : head.split(":")
  const right = tail === undefined || tail === "" ? [] : tail.split(":")
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")
}

async function spend(db: Db, key: string, windowStart: number): Promise<number> {
  const [row] = await db
    .insert(authCodeLimits)
    .values({ key, windowStart, count: 1 })
    .onConflictDoUpdate({
      target: [authCodeLimits.key, authCodeLimits.windowStart],
      set: { count: sql`${authCodeLimits.count} + 1` },
    })
    .returning({ count: authCodeLimits.count })
  return row!.count
}

/**
 * Можно ли выпустить код. IP → почта → сервис; отказ на шаге не трогает следующие счётчики: иначе один IP исчерпал бы
 * предел сервиса и закрыл вход кодом всем.
 */
export async function codeAllowed(
  db: Db,
  input: { readonly ip: string; readonly email: SignInEmail },
  now: number,
): Promise<"yes" | "person" | "service"> {
  const day = now - (now % DAY)
  if ((await spend(db, await sha256Hex(`ip:${ipBucket(input.ip)}`), day)) > PER_IP_DAY) return "person"
  if ((await spend(db, await sha256Hex(`email:${input.email}`), now - (now % HOUR))) > PER_EMAIL_HOUR) return "person"
  if ((await spend(db, "all", day)) > PER_SERVICE_DAY) return "service"
  return "yes"
}
