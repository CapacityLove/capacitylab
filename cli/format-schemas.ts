// The formats `capacitylab-load schema` prints. Those with an address of their own are also files of the site
// (scripts/site-schemas.ts).
import { Schema } from "effect"
import { Summary } from "../shared/analysis/summary.js"
import { LoadPlan } from "../shared/load-plan.js"
import { arazzoJsonSchema, formatJsonSchema, type JsonSchema, manifestJsonSchema } from "./contracts/json-schema.js"
import { RunEvent } from "./events.js"
import { COMMAND_DATA, envelopeSchema } from "./output-schema.js"

const envelopes = Schema.Union(
  Object.keys(COMMAND_DATA).flatMap((command) =>
    [false, true].flatMap((failed) => envelopeSchema(command, failed) ?? []),
  ),
)

const FORMATS = {
  arazzo: arazzoJsonSchema,
  manifest: manifestJsonSchema,
  plan: () => formatJsonSchema("load-plan/1.json", "CapacityLab load plan", LoadPlan),
  summary: () => formatJsonSchema("summary/2.json", "CapacityLab run summary", Summary),
  events: () => formatJsonSchema("run-events/1.json", "CapacityLab run events, one line each", RunEvent),
  cli: () => formatJsonSchema("cli/1.json", "Output of capacitylab-load --json", envelopes),
}

export const formatSchema = (format: keyof typeof FORMATS): JsonSchema => FORMATS[format]()

export const formatSchemaText = (format: keyof typeof FORMATS) => JSON.stringify(formatSchema(format), null, 2)
