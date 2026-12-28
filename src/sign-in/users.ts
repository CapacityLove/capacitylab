// Люди входа: помощь оператора, удаление и уборка.
import { and, eq, isNotNull, lt, notExists } from "drizzle-orm"
import { authCodeLimits, authSessions, authUsers, authVerifications, keys, type Db } from "../db"
import { HttpError } from "../http"
import { signInEmailOf } from "./email"

const notFound = () => new HttpError(404, "user_not_found", "No such user.")

export async function requireUser(db: Db, userId: string): Promise<void> {
  const [user] = await db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, userId)).limit(1)
  if (user === undefined) throw notFound()
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString())

export async function findUser(db: Db, rawEmail: string) {
  const email = signInEmailOf(rawEmail)
  if (email === undefined) throw new HttpError(400, "invalid_email", "email must be one ASCII address.")
  const [found] = await db
    .select({ user: authUsers, keyId: keys.id, revokedAt: keys.revokedAt })
    .from(authUsers)
    .leftJoin(keys, eq(keys.clerkUserId, authUsers.id))
    .where(eq(authUsers.email, email))
    .limit(1)
  if (found === undefined) throw notFound()
  return {
    user_id: found.user.id,
    email: found.user.email,
    created_at: found.user.createdAt.toISOString(),
    delete_requested_at: iso(found.user.deleteRequestedAt),
    key_id: found.keyId,
    key_revoked_at: iso(found.revokedAt),
  }
}

export async function signOutUser(db: Db, userId: string) {
  await requireUser(db, userId)
  const ended = await db.delete(authSessions).where(eq(authSessions.userId, userId)).returning({ id: authSessions.id })
  return { user_id: userId, sessions_ended: ended.length }
}

/** Ни один счёт не ссылается на пользователя: проверка и удаление — один запрос. */
const withoutAccount = (db: Db) =>
  notExists(db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, authUsers.id)))

export async function deleteUser(db: Db, userId: string) {
  await requireUser(db, userId)
  const gone = await db
    .delete(authUsers)
    .where(and(eq(authUsers.id, userId), withoutAccount(db)))
    .returning({ id: authUsers.id })
  if (gone.length === 0) throw new HttpError(409, "user_linked", "The user has an account: unlink or delete it first.")
  return { user_id: userId, deleted: true as const }
}

/** Просьба об удалении: отметка и конец всех сессий. Раньше закрытия счёта — иначе вторая вкладка открыла бы новый. */
export const askDeletion = (db: Db, userId: string, now: number) =>
  [
    db.update(authUsers).set({ deleteRequestedAt: now }).where(eq(authUsers.id, userId)),
    db.delete(authSessions).where(eq(authSessions.userId, userId)),
  ] as const

const asked = (db: Db) => and(isNotNull(authUsers.deleteRequestedAt), withoutAccount(db))

/** Удалить просившего, если его счёт закрыт; привязка Google уходит каскадом. */
export async function deleteAskedUser(db: Db, userId: string): Promise<void> {
  await db.delete(authUsers).where(and(eq(authUsers.id, userId), asked(db)))
}

const DAY = 24 * 3_600_000

/**
 * Cron: просившие об удалении без счёта, истёкшие сессии, коды и счётчики. Пользователя без отметки не трогает никогда:
 * «нет счёта» читается из проекции, которая отстаёт от модели.
 */
export async function sweepSignIn(db: Db, now: number): Promise<number> {
  const at = new Date(now)
  const gone = await db.delete(authUsers).where(asked(db)).returning({ id: authUsers.id })
  await db.batch([
    db.delete(authSessions).where(lt(authSessions.expiresAt, at)),
    db.delete(authVerifications).where(lt(authVerifications.expiresAt, at)),
    db.delete(authCodeLimits).where(lt(authCodeLimits.windowStart, now - DAY)),
  ])
  return gone.length
}
