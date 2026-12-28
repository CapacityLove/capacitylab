// Строки «Анализа» и живой подсказки: что увидели → что делать, с иконкой важности.
import type { Insight, Severity } from "../../shared/analysis/views/insights"
import { insightTextEn } from "../../shared/analysis/views/insight-text"
import { Icon } from "./icon"
import type { IconName } from "./icons"
import type { Lang } from "./i18n"
import { formatNumber, formatShare } from "../../shared/views/units"

const SEVERITY: Record<Severity, { name: IconName; color: string }> = {
  ok: { name: "circle-check", color: "var(--success)" },
  warn: { name: "triangle-exclamation-point", color: "var(--warning)" },
  bad: { name: "circle-x", color: "var(--destructive)" },
}

const num = (value: number, digits = 0) => formatNumber(value, "ru", digits)
const pct = (share: number) => formatShare(share, "ru")
const ms = (value: number) => `${num(value)} мс`
const times = (ratio: number) => `${num(ratio, 1)}×`

/** «; через него идут 70 % транзакций» — доля транзакций плана через операцию, если известна. */
const through = (share: number | undefined) => (share === undefined ? "" : `; через него идут ${pct(share)} транзакций`)

/** Текст вывода по-русски: [что увидели, что делать]; `nameOf` — имя операции из плана. */
function insightTextRu(insight: Insight, nameOf: (id: string) => string): readonly [string, string] {
  switch (insight.rule) {
    case "not_delivered":
      return [
        `Ступень ${insight.stage}: генератор не довёз нагрузку${insight.why === undefined ? "" : ` — ${insight.why}`}`,
        "Цифры ступени не о цели — повторите прогон",
      ]
    case "slo_stop":
      return [
        `Остановлен по SLO${insight.stage === null ? "" : ` на ступени ${insight.stage}`}${insight.held === null ? "" : `, держал ${insight.held}`}`,
        "Ищите узкое место на этой ступени",
      ]
    case "errors": {
      const who = insight.operation === "" ? "Прогон" : nameOf(insight.operation)
      const why = insight.reason === null ? "" : `, чаще ${insight.reason}`
      return [
        `${who}: ${pct(insight.rate)} ошибок${why}${through(insight.transactions)}`,
        "Разберите ошибки операции в таблице",
      ]
    }
    case "fast_fail_distortion":
      return [
        `Ошибки быстрее успешных ответов: err p50 ${ms(insight.err_p50_ms)} против OK ${ms(insight.ok_p50_ms)} (${pct(insight.failed_rate)} ошибок)`,
        "Смотрите время успешных ответов отдельно от ошибок",
      ]
    case "timeout_distortion":
      return [
        `Таймауты раздувают хвост: err p95 ${ms(insight.err_p95_ms)} против OK ${ms(insight.ok_p95_ms)}, общий p99 ${ms(insight.total_p99_ms)}`,
        "Смотрите p95/p99 успешных ответов отдельно",
      ]
    case "low_connection_reuse":
      return [
        `Переиспользование соединений ${pct(insight.reuse_rate)} (${insight.new_conns} новых на ${insight.requests} запросов)${insight.stage_drop === undefined ? "" : `; на ${insight.stage_drop.to_stage} упало с ${pct(insight.stage_drop.from_rate)} до ${pct(insight.stage_drop.to_rate)}`}`,
        "Проверьте keep-alive на сервере и прокси, не поднимайте RPS",
      ]
    case "stage_carryover":
      return [
        `Ступень ${insight.stage}: очередь не рассосалась к старту${insight.pause_end_in_flight === undefined ? "" : ` (в паузе ${num(insight.pause_end_in_flight, 1)} в полёте)`}`,
        "Дайте очереди дренироваться или снизьте RPS",
      ]
    case "retrograde_throughput":
      return [
        `Goodput упал на ${pct(insight.drop)} со ступени ${insight.from_stage} на ${insight.to_stage}, in-flight вырос ${times(insight.to_in_flight_avg / Math.max(0.01, insight.from_in_flight_avg))}`,
        "Остановитесь ниже точки обвала и подтвердите soak",
      ]
    case "failure_onset":
      return insight.kind === "queue_before_errors"
        ? [
            `Ступень ${insight.stage}: ошибки пошли после роста p95 за ${num(insight.lead_s ?? 0, 1)} с`,
            "Цель захлебнулась очередью — снизьте RPS и проверьте пул",
          ]
        : [
            `Ступень ${insight.stage}: ошибки начались сразу без роста p95`,
            "Похоже на rate limit или WAF — проверьте коды и лимиты",
          ]
    case "attribution":
      return [
        `Деградация p95 +${num(insight.delta_p95_ms)} мс: ${insight.scope === "region" ? `регион ${insight.region ?? "?"}` : "общий источник"}`,
        "Ищите причину в этой области, а не во всём стенде",
      ]
    case "regional_tail_spread":
      return [
        `Регион ${insight.region}: хвост p99−p50 ${num(insight.spread_ms)} мс против ${num(insight.other_median_spread_ms)} мс у остальных`,
        "Ищите локальную проблему в этом регионе",
      ]
    case "odd_machine":
      return [
        `Машина ${insight.name} хуже остальных ${insight.others}: p95 ${ms(insight.p95_ms)}, ошибок ${pct(insight.failed_rate)}`,
        "Проверьте её и её сеть раньше, чем цель",
      ]
    case "rate_limited":
      return [
        `Доля ответов 429 выросла до ${pct(insight.share)} на ${insight.stage} (на первой ступени ${pct(insight.first_share)}): возможно, отвечает ограничитель частоты`,
        `Ограничитель цели видит ${insight.addresses === 1 ? "один наш адрес" : `наших адресов: ${insight.addresses}`}: пропустите нагрузку или поднимите его предел и сравните`,
      ]
    case "knee":
      return [
        `Колено на ${insight.stage}: p95 ${ms(insight.p95)}, в ${times(insight.ratio)} выше начала`,
        "Предел — ступень перед ней",
      ]
    case "timing_phase":
      return [
        `Фаза ${insight.phase} объясняет ${pct(insight.share)} роста p95 (+${num(insight.delta_ms)} мс) между ${insight.from_stage} и ${insight.to_stage}`,
        "Ищите узкое место в этой фазе HTTP-запроса",
      ]
    case "tail_shape":
      return insight.kind === "tail_only"
        ? [
            `Хвост вырос быстрее медианы: p99 ×${num(insight.p99_ratio, 1)}, p50 ×${num(insight.p50_ratio, 2)}`,
            "Ищите блокировки, пул, GC или contention",
          ]
        : [
            `Вся кривая сдвинулась пропорционально: p50 ×${num(insight.p50_ratio, 1)}, p99 ×${num(insight.p99_ratio, 1)}`,
            "Ищите насыщение CPU, SQL или сети",
          ]
    case "coordinated_omission":
      return [
        `${nameOf(insight.operation)}: ожидание слота добавило ~${num(insight.queue_delay_p95_ms)} мс (intended p95 ${ms(insight.intended_p95_ms)} против actual ${ms(insight.actual_p95_ms)})`,
        "Это coordinated omission: смотрите intended и ограничьте in-flight",
      ]
    case "drift":
      return [
        `Дрейф p95: ${ms(insight.start_p95_ms)} → ${ms(insight.end_p95_ms)}${insight.slope_ms_per_min === undefined ? "" : ` (+${num(insight.slope_ms_per_min, 1)} мс/мин)`}${insight.eta_to_slo_min === undefined ? "" : `, до SLO ~${num(insight.eta_to_slo_min)} мин`}`,
        "Ищите утечку или растущую очередь, подтвердите soak",
      ]
    case "changepoint": {
      const delta = `${insight.delta_p95_ms >= 0 ? "+" : ""}${num(insight.delta_p95_ms)}`
      return [
        `${insight.delta_p95_ms >= 0 ? "Скачок" : "Снижение"} p95 на ${num(insight.at_s)} с: ${ms(insight.before_p95_ms)} → ${ms(insight.after_p95_ms)} (${delta} мс)`,
        insight.delta_p95_ms >= 0
          ? "Ищите событие или деградацию в этот момент"
          : "Проверьте, что изменилось к лучшему: кеш, масштабирование или освобождение ресурсов",
      ]
    }
    case "periodic_spikes":
      return [
        `Периодические спайки p99 каждые ~${num(insight.period_s)} с (${insight.count} раз, пик ${ms(insight.peak_p99_ms)})`,
        "Ищите GC, checkpoint или cron с этим периодом",
      ]
    case "bimodal":
      return [
        `${insight.operation === undefined ? "Распределение" : nameOf(insight.operation)}: два режима ${ms(insight.modes[0].center_ms)} (${pct(insight.modes[0].share)}) и ${ms(insight.modes[1].center_ms)} (${pct(insight.modes[1].share)})`,
        "Проверьте cache hit/miss, retry или больную ноду",
      ]
    case "payload_anomaly":
      return [
        `Размер ответа ${nameOf(insight.operation)} изменился ${num(insight.from_bytes)} → ${num(insight.to_bytes)} Б (×${num(insight.ratio, 2)})`,
        "Проверьте сжатие и формат ответа",
      ]
    case "faster":
      return [
        `${nameOf(insight.operation)}: p95 ${ms(insight.from)} → ${ms(insight.to)}, быстрее нагрузки${through(insight.transactions)}`,
        "Начните разбор с этой операции",
      ]
    case "cache":
      return [
        `${nameOf(insight.operation)}: ${pct(insight.share)} ответов из кеша${through(insight.transactions)}`,
        "Нагрузка не доходит до сервера — обойдите кеш",
      ]
    case "holds":
      return ["Все ступени выдержаны без ошибок", "Повышайте нагрузку следующим прогоном"]
  }
}

/** Текст вывода: [что увидели, что делать]; английский — тот же, что в отчёте и терминале. */
export const insightText = (lang: Lang, insight: Insight, nameOf: (id: string) => string) =>
  lang === "ru" ? insightTextRu(insight, nameOf) : insightTextEn(insight, nameOf)

/** Одна строка вывода с иконкой важности. */
export function InsightLine(props: { lang: Lang; insight: Insight; nameOf: (id: string) => string }) {
  const [seen, todo] = insightText(props.lang, props.insight, props.nameOf)
  const icon = SEVERITY[props.insight.severity]
  return (
    <li class="insight">
      <Icon name={icon.name} color={icon.color} size={18} />
      <span>
        <strong>{seen}</strong>
        <span class="muted">{todo}</span>
      </span>
    </li>
  )
}
