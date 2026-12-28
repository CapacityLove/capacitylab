import { expect, it } from "vitest"
import { workflowLeafId } from "../cli/contracts/workflow-program"
import leafIds from "./fixtures/engine/leaf-ids.json"

// Разойдутся id — запрос шага не найдёт свой предел, и каждая итерация упадёт с workflow_requests_exhausted.
it("id шага структурной программы тот же, что у движка", () => {
  expect(leafIds.cases.map((c) => workflowLeafId(c.workflow, c.step))).toEqual(leafIds.cases.map((c) => c.leaf))
})
