// The guides built into the CLI. A new file of landing/site/docs is added here: cli/test/docs.test.ts compares.
import ACCESS from "../landing/site/docs/access.md" with { type: "text" }
import API from "../landing/site/docs/api.md" with { type: "text" }
import CACHE_LAYERS from "../landing/site/docs/cache-layers.md" with { type: "text" }
import CHAOS_TESTING from "../landing/site/docs/chaos-testing.md" with { type: "text" }
import CI from "../landing/site/docs/ci.md" with { type: "text" }
import DATA_VOLUME from "../landing/site/docs/data-volume.md" with { type: "text" }
import DIAGNOSE_RESULT from "../landing/site/docs/diagnose-result.md" with { type: "text" }
import EXTERNAL_DEPENDENCIES from "../landing/site/docs/external-dependencies.md" with { type: "text" }
import FIND_CAPACITY from "../landing/site/docs/find-capacity.md" with { type: "text" }
import IMPORT from "../landing/site/docs/import.md" with { type: "text" }
import LLM_INFERENCE from "../landing/site/docs/llm-inference.md" with { type: "text" }
import LOAD_FORMAT from "../landing/site/docs/load-format.md" with { type: "text" }
import MIGRATE from "../landing/site/docs/migrate.md" with { type: "text" }
import MIGRATE_ARTILLERY from "../landing/site/docs/migrate-artillery.md" with { type: "text" }
import MIGRATE_GATLING from "../landing/site/docs/migrate-gatling.md" with { type: "text" }
import MIGRATE_JMETER from "../landing/site/docs/migrate-jmeter.md" with { type: "text" }
import MIGRATE_K6 from "../landing/site/docs/migrate-k6.md" with { type: "text" }
import MIGRATE_LOADRUNNER from "../landing/site/docs/migrate-loadrunner.md" with { type: "text" }
import MIGRATE_LOCUST from "../landing/site/docs/migrate-locust.md" with { type: "text" }
import MIGRATE_PLAYWRIGHT from "../landing/site/docs/migrate-playwright.md" with { type: "text" }
import MONITORING_SETUP from "../landing/site/docs/monitoring-setup.md" with { type: "text" }
import ONBOARD from "../landing/site/docs/onboard.md" with { type: "text" }
import OPTIMIZE_BY_ARCHETYPE from "../landing/site/docs/optimize-by-archetype.md" with { type: "text" }
import OTEL from "../landing/site/docs/otel.md" with { type: "text" }
import RECORD_HAR from "../landing/site/docs/record-har.md" with { type: "text" }
import RESULTS from "../landing/site/docs/results.md" with { type: "text" }
import STABILITY from "../landing/site/docs/stability.md" with { type: "text" }
import TEST_ENVIRONMENTS from "../landing/site/docs/test-environments.md" with { type: "text" }
import WEBSOCKET from "../landing/site/docs/websocket.md" with { type: "text" }
import WORKLOAD_PROFILE from "../landing/site/docs/workload-profile.md" with { type: "text" }

export const DOCS: Readonly<Record<string, string>> = {
  access: ACCESS,
  api: API,
  "cache-layers": CACHE_LAYERS,
  "chaos-testing": CHAOS_TESTING,
  ci: CI,
  "data-volume": DATA_VOLUME,
  "diagnose-result": DIAGNOSE_RESULT,
  "external-dependencies": EXTERNAL_DEPENDENCIES,
  "find-capacity": FIND_CAPACITY,
  import: IMPORT,
  "llm-inference": LLM_INFERENCE,
  "load-format": LOAD_FORMAT,
  migrate: MIGRATE,
  "migrate-artillery": MIGRATE_ARTILLERY,
  "migrate-gatling": MIGRATE_GATLING,
  "migrate-jmeter": MIGRATE_JMETER,
  "migrate-k6": MIGRATE_K6,
  "migrate-loadrunner": MIGRATE_LOADRUNNER,
  "migrate-locust": MIGRATE_LOCUST,
  "migrate-playwright": MIGRATE_PLAYWRIGHT,
  "monitoring-setup": MONITORING_SETUP,
  onboard: ONBOARD,
  "optimize-by-archetype": OPTIMIZE_BY_ARCHETYPE,
  otel: OTEL,
  "record-har": RECORD_HAR,
  results: RESULTS,
  stability: STABILITY,
  "test-environments": TEST_ENVIRONMENTS,
  websocket: WEBSOCKET,
  "workload-profile": WORKLOAD_PROFILE,
}
