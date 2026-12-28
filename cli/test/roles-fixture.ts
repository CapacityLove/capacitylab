import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A LOAD/ folder with a setup workflow (creates products, outputs their ids), a teardown that
 * deletes the first one, a background workflow and a load workflow that picks a setup id.
 * `extra` lines go into x-capacitylab-load; `roles` replaces the role keys.
 */
export function rolesFolder(options: { roles?: string; inputs?: string; mix?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-roles-"))
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---
Roles fixture.
`,
  )
  const target = "{$sourceDescriptions.target.url}"
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info:
  title: "Shop"
  version: "1"
sourceDescriptions:
  - name: "target"
    url: "./openapi.yaml"
    type: "openapi"
workflows:
  - workflowId: "seed"
    summary: "Create test products"
    steps:
      - stepId: "create"
        operationPath: "${target}#/paths/~1test~1products/post"
        successCriteria:
          - condition: "$statusCode == 201"
        outputs:
          ids: "$response.body#/ids"
  - workflowId: "cleanup"
    summary: "Delete test products"
    inputs:
      type: "object"
      properties:
        ids: {type: "array"}
    steps:
      - stepId: "remove"
        operationPath: "${target}#/paths/~1test~1cleanup/get"
        parameters:
          - {name: "first", in: "query", value: "$inputs.ids#/0"}
        successCriteria:
          - condition: "$statusCode == 200"
  - workflowId: "refresh"
    summary: "Refresh the search index"
    steps:
      - stepId: "reindex"
        operationPath: "${target}#/paths/~1admin~1reindex/get"
        successCriteria:
          - condition: "$statusCode == 200"
  - workflowId: "browse"
    summary: "Open a product"
    inputs:
      type: "object"
      properties:
        product: {type: "string"}
    steps:
      - stepId: "view"
        operationPath: "${target}#/paths/~1products/get"
        parameters:
          - {name: "id", in: "query", value: "$inputs.product"}
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 5}
  mix: ${options.mix ?? "{browse: 1}"}
  objective: {kind: none}
  units:
    browse: {one: "view", many: "views"}
${
  options.roles ??
  `  setup: seed
  teardown: cleanup
  background:
    refresh: {rate: 0.5}`
}
  inputs:
${
  options.inputs ??
  `    browse:
      product: {kind: setup, from: "$steps.create.outputs.ids", pick: true}
    cleanup:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}`
}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
`,
  )
  return dir
}
