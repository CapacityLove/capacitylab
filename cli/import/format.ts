/** Что получает и отдаёт разбор одного формата. */
import type { CapabilityTable } from "./capabilities.js"
import type { Plan } from "./model.js"
import type { Reporter } from "./report.js"
import type { Secrets } from "./secrets.js"

export const FORMATS = ["har", "postman", "openapi", "curl", "jmeter", "k6", "artillery"] as const
export type FormatName = (typeof FORMATS)[number]

export type SourceFile = Readonly<{ name: string; bytes: Uint8Array; text: string }>

/** Соседние файлы исходника; undefined — файла нет или он вне папки исходника. */
export type Neighbours = Readonly<{ read: (reference: string) => Uint8Array | undefined }>

/** Флаги, которые понимают отдельные форматы. */
export type FormatOptions = Readonly<{
  /** Файлы `--with`: среды и глобальные переменные Postman. */
  environments: readonly SourceFile[]
  folder?: string
  /** Путь от папки LOAD/ до описания OpenAPI, если README его примет. */
  descriptionPath?: string
  tags: readonly string[]
  operations: readonly string[]
  paths: readonly string[]
  pauses: "none" | "recorded" | Readonly<{ minMs: number; maxMs: number }>
  splitPage: boolean
  collapseRepeats: boolean
  /** Переход и запрос по его адресу — один запрос. */
  collapseRedirects: boolean
  /** Одновременные запросы записи — параллельными шагами. */
  parallel: boolean
  /** Переменные среды `-e ИМЯ=значение`: значения условий и чисел k6. */
  env: Readonly<Record<string, string>>
  /** `--options`: настройки k6, посчитанные им самим. */
  k6Options?: SourceFile
  /** `--requests`: запись HAR вместо запросов скрипта. */
  requests?: SourceFile
  /** Свойства JMeter `-J`. */
  properties: Readonly<Record<string, string>>
}>
export const NO_FORMAT_OPTIONS: FormatOptions = {
  environments: [],
  tags: [],
  operations: [],
  paths: [],
  pauses: "recorded",
  splitPage: false,
  collapseRepeats: false,
  collapseRedirects: false,
  parallel: false,
  env: {},
  properties: {},
}

export type FormatInput = Readonly<{
  file: SourceFile
  neighbours: Neighbours
  report: Reporter
  secrets: Secrets
  table: CapabilityTable
  options: FormatOptions
}>
export type Format = (input: FormatInput) => Plan
