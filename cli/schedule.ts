// Время старта отложенного прогона из флага --at (сервер: POST /runs с start_at).
/**
 * --at: ISO time with an offset as is, or HH:MM as the next such local time. Undefined when not a time.
 */
export function parseAt(raw: string, now: number): string | undefined {
  const clock = /^(\d{1,2}):(\d{2})$/u.exec(raw.trim())
  if (clock) {
    const hours = Number(clock[1])
    const minutes = Number(clock[2])
    if (hours > 23 || minutes > 59) return undefined
    const at = new Date(now)
    at.setHours(hours, minutes, 0, 0)
    if (at.getTime() <= now) at.setDate(at.getDate() + 1)
    return at.toISOString()
  }
  // An ISO time must name its offset (Z or +03:00): otherwise "02:00" depends on the machine's zone.
  if (!/T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/u.test(raw.trim())) return undefined
  const parsed = Date.parse(raw.trim())
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}
