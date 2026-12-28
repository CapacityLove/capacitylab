// Учебный магазин о прогоне: не хватало ли ему процессора (stand/demo, 6.25).
import { Option, Schema } from "effect"
import { DEMO_ORIGIN, demoStatusUrl } from "../shared/demo"
import { HttpError } from "./http"

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ noisy: Schema.Boolean })))
const TIMEOUT_MS = 5000

/** Замер на перегруженном стенде эталоном не бывает. Стенд молчит или уже забыл прогон (час) — не мешаем. */
export async function requireQuietDemo(
  fetcher: typeof fetch,
  run: Readonly<{ id: string }>,
  origins: readonly string[],
): Promise<void> {
  if (!origins.includes(DEMO_ORIGIN)) return
  const text = await fetcher(demoStatusUrl(run.id), { signal: AbortSignal.timeout(TIMEOUT_MS) }).then(
    (response) => (response.ok ? response.text() : ""),
    () => "",
  )
  if (Option.getOrUndefined(decodeStatus(text))?.noisy !== true) return
  throw new HttpError(
    409,
    "baseline_not_eligible",
    "This run cannot be pinned as a baseline: the training shop's own machine was overloaded during it (noisy stand). Run it again.",
    { run_id: run.id },
  )
}
