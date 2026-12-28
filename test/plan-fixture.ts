// План capacitylab.load-plan/1 для тестов предпросмотра и расписания: один workflow, одна операция.
export const plan = (
  overrides: { digest?: string; headers?: Record<string, string>; body?: unknown; requiredSecretEnv?: string[] } = {},
) => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: overrides.digest ?? "digest-preview-v1",
  title: "Shop",
  targets: { target: "https://shop.example.com/" },
  operations: [
    {
      id: "op_cart",
      name: "Корзина",
      method: "POST",
      path: "/api/cart",
      headers: overrides.headers ?? {},
      ...(overrides.body === undefined ? {} : { body: overrides.body }),
    },
  ],
  requiredSecretEnv: overrides.requiredSecretEnv ?? [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "browse",
      deploymentId: "target",
      operationId: "op_cart",
      program: { id: "browse", name: "Browse cart", steps: [{ stepId: "cart", operationId: "op_cart" }] },
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: 30,
          startRateMilli: 20000,
          rateMilli: 20000,
        },
      ],
      maxInFlight: 40,
      drainSeconds: 10,
    },
  ],
})
