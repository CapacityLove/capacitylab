import type { TokenUsage } from "./summary.js"

const percentOf = (part: number, whole: number) => (whole === 0 ? "—" : `${((100 * part) / whole).toFixed(1)}%`)
/** Кеш и рассуждения словами; о чём провайдер молчал, то «not reported», а не ноль. */
export function tokenUsageText(usage: TokenUsage, requests: number): string[] {
  const of = (known: number) => (known < requests ? ` (of ${known} streams that report it)` : "")
  const cache =
    usage.cache_read === undefined || usage.cache_input === undefined
      ? "prompt cache not reported"
      : `prompt cache ${percentOf(usage.cache_read, usage.cache_input)} of input tokens${(usage.cache_write ?? 0) > 0 ? `, ${usage.cache_write} written` : ""}${of(usage.cache_known)}`
  const hit = usage.first_event_hit_ms
  const miss = usage.first_event_miss_ms
  return [
    cache,
    ...(hit === undefined || miss === undefined
      ? []
      : [`first event p50 ${Math.round(hit.med)} ms on a cache hit, ${Math.round(miss.med)} ms on a miss`]),
    ...(usage.reasoning === undefined || usage.reasoning_output === undefined
      ? []
      : [
          `reasoning ${percentOf(usage.reasoning, usage.reasoning_output)} of output tokens${of(usage.reasoning_known)}`,
        ]),
    ...(usage.input_len === undefined
      ? []
      : [`input p50 ${Math.round(usage.input_len.med)}, p95 ${Math.round(usage.input_len.p95)} tokens`]),
    ...(usage.output_len === undefined
      ? []
      : [`output p50 ${Math.round(usage.output_len.med)}, p95 ${Math.round(usage.output_len.p95)} tokens`]),
  ]
}
