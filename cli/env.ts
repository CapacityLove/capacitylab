// The CLI's own environment variables, read once through Config (#568): commands read `cliEnv` and pass the values
// on; helpers take values instead of reading process.env. A scenario's secrets (any names) are not here: the run
// resolves them from the whole environment (resolveSecrets).
import { Config, Effect, Option } from "effect"

/** A variable that is unset or blank reads as undefined, like `process.env[name] || undefined` before. */
export const optionalText = (name: string): Config.Config<string | undefined> =>
  Config.map(Config.option(Config.String(name)), (value) =>
    Option.isSome(value) && value.value.trim() !== "" ? value.value : undefined,
  )

export const CliEnv = Config.all({
  CAPACITYLAB_KEY: optionalText("CAPACITYLAB_KEY"),
  CAPACITYLAB_API_URL: optionalText("CAPACITYLAB_API_URL"),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalText("OTEL_EXPORTER_OTLP_ENDPOINT"),
  /** "true" in a GitHub Actions job: warnings become annotations. */
  GITHUB_ACTIONS: optionalText("GITHUB_ACTIONS"),
  OTEL_EXPORTER_OTLP_HEADERS: optionalText("OTEL_EXPORTER_OTLP_HEADERS"),
  OTEL_EXPORTER_OTLP_CERTIFICATE: optionalText("OTEL_EXPORTER_OTLP_CERTIFICATE"),
  OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: optionalText("OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE"),
  OTEL_EXPORTER_OTLP_CLIENT_KEY: optionalText("OTEL_EXPORTER_OTLP_CLIENT_KEY"),
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: optionalText("OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE"),
  OTEL_METRIC_EXPORT_INTERVAL: optionalText("OTEL_METRIC_EXPORT_INTERVAL"),
  OTEL_RESOURCE_ATTRIBUTES: optionalText("OTEL_RESOURCE_ATTRIBUTES"),
  OTEL_SERVICE_NAME: optionalText("OTEL_SERVICE_NAME"),
})
export type CliEnv = Config.Success<typeof CliEnv>

/** The variables of this process. Optional text cannot fail to read, so a ConfigError here is a defect. */
export const cliEnv: Effect.Effect<CliEnv> = Effect.orDie(CliEnv)
