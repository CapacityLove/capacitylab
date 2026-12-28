// Какой движок исполняет прогон: по умолчанию Go; Blood оператор включает на ключ
// доступа, и только пока у сервиса есть его образ (BLOOD_IMAGE). Выбор делается один раз, при приёме прогона.
import { eq } from "drizzle-orm"
import { CLOUD_ENGINE, type EngineId } from "../shared/requirements"
import { agentRegionsOf } from "./agent"
import { keyEngines, type Db } from "./db"
import type { KeyGrant, RegionShare } from "./rules"

type EngineEnv = Pick<Env, "AGENT_REGIONS"> & { readonly FLY_IMAGE: string; readonly BLOOD_IMAGE: string }

/**
 * Движок прогона. У Blood один образ — приложения FLY_APP: ключ со static_egress (своё приложение) и регионы агентов
 * (своя машина с архивом Go) остаются на Go, что бы ни включил оператор.
 */
export const engineOf = (
  env: EngineEnv,
  key: Pick<KeyGrant, "engine" | "staticEgress">,
  shares: ReadonlyArray<Pick<RegionShare, "region">> = [],
): EngineId =>
  key.engine === "blood" &&
  env.BLOOD_IMAGE !== "" &&
  key.staticEgress !== true &&
  !shares.some(({ region }) => agentRegionsOf(env).includes(region))
    ? "blood"
    : CLOUD_ENGINE

export const imageOf = (env: EngineEnv, engine: EngineId): string =>
  engine === "blood" ? env.BLOOD_IMAGE : env.FLY_IMAGE

/** Движок и версия (тег образа) — в описание прогона: после переключения ключа идущий прогон остаётся при своих. */
export const engineBuildOf = (env: EngineEnv, engine: EngineId) => {
  const image = imageOf(env, engine)
  return { name: engine, version: image.slice(image.lastIndexOf(":") + 1) }
}

/** Движок ключа из строки `key_engines`; нет строки — умолчание сервиса. */
export const storedEngineOf = (row: { readonly engine: string } | null | undefined): EngineId | undefined =>
  row?.engine === "blood" ? "blood" : undefined

/** Оператор: `go` удаляет строку, поэтому возврат на Go — отсутствие выбора. */
export async function setKeyEngine(db: Db, accessKeyId: string, engine: EngineId, now: number): Promise<void> {
  if (engine !== "blood") {
    await db.delete(keyEngines).where(eq(keyEngines.accessKeyId, accessKeyId))
    return
  }
  await db
    .insert(keyEngines)
    .values({ accessKeyId, engine, setAt: now })
    .onConflictDoUpdate({ target: keyEngines.accessKeyId, set: { engine, setAt: now } })
}

/** Оператор: все ключи обратно на Go одной командой. */
export const resetKeyEngines = async (db: Db): Promise<string[]> =>
  (await db.delete(keyEngines).returning({ id: keyEngines.accessKeyId })).map(({ id }) => id)
