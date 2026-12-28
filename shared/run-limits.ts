/**
 * Пределы одного облачного прогона, которые у каждого ключа свои (`POST /admin/keys/:id/limits`).
 * `default` — у нового ключа; `ceiling` — выше не поднимается ни один ключ. Потолок workflow и
 * секретов равен пределу формата LOAD/ в CLI; потолок размера держат память Worker и генератора.
 * Worker проверяет их при `POST /runs`, `capacitylab-load check` предупреждает по умолчаниям.
 */
export const RUN_LIMITS = {
  /** Тело `POST /runs`: spec с данными, секреты и поля прогона, в байтах. */
  requestBytes: { default: 2 * 1024 * 1024, ceiling: 8 * 1024 * 1024 },
  /** Сценарии прогона: workflow смеси и фоновые (setup и teardown не считаются). */
  workflows: { default: 32, ceiling: 50 },
  /** Секреты прогона. */
  secrets: { default: 16, ceiling: 50 },
  /** Машины прогона в одном регионе; потолок — `MAX_PARTS`. */
  machines: { default: 8, ceiling: 50 },
} as const

/** Метка прогона для выборки серий: `release`, `v1.4.2`, `branch=main`. Сервис и CLI проверяют одно правило. */
export const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:=/+-]{0,63}$/u
/** Начало метки, которой CLI помечает прогон части сценария (`--workflow`). */
export const PARTIAL_TAG = "partial:"
export const MAX_TAGS = 10

/** Машин (частей) на один прогон — технический потолок: больше не принимают ни допуск, ни модель счёта. */
export const MAX_PARTS = RUN_LIMITS.machines.ceiling
/** Регионов у прогона: в каждом своя машина, а доля меньше 5 % ничего не показывает. */
export const MAX_REGIONS = 8
/** Прогон из нескольких регионов: доля каждого — не меньше 1/20 плана. */
export const MIN_REGION_SHARE = 1 / 20

/** `2 MiB`, `1.5 MiB`, `900 KiB`: размер для сообщений. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`
}

/** Регион прогона, не назвавшего свой: прогоны до выбора региона шли из Франкфурта. */
export const DEFAULT_REGION = "fra"

/** Чем меняют нагрузку на ходу (`shared/live-control.ts`). */
export const CONTROL_COMMANDS = ["rate", "pause", "resume", "hold", "next"] as const
export type ControlDo = (typeof CONTROL_COMMANDS)[number]
/** Команд на прогон. */
export const CONTROLS_MAX = 100
/** Ступеней в сводке: 64 из плана и до двух от каждой команды. */
export const STAGES_MAX = 64 + 2 * CONTROLS_MAX
