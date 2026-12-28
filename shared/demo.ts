/** Учебный магазин (stand/demo, 6.25): цель для первого прогона, открытая любому ключу без доказательства. */
export const DEMO_HOST = "demo.capacitylab.dev"
export const DEMO_ORIGIN = `https://${DEMO_HOST}`
/** Итераций в секунду и секунд нагрузки одного прогона на него. */
export const DEMO_MAX_RPS = 20
export const DEMO_MAX_DURATION_S = 120

/** Где стенд говорит, хватало ли ему процессора, пока шёл прогон. */
export const demoStatusUrl = (runId: string) => `${DEMO_ORIGIN}/status?run=${encodeURIComponent(runId)}`
