// A service that knows the key's engine, for the tests of `run`: what the command asked for and what it sent.
export const me = (engine?: "blood") => ({
  key_id: "key_1",
  label: "ci",
  balance: 1200,
  allowed_hosts: ["shop.example.com"],
  host_proof: {
    line: "capacitylab-verify=key_1",
    file_path: "/.well-known/capacitylab-verify.txt",
    dns_name: "_capacitylab-verify",
  },
  max_rps: 100,
  max_duration_s: 600,
  max_concurrent_runs: 5,
  single_run_max_rps: 100,
  static_egress: false,
  private_reports: false,
  ...(engine === undefined ? {} : { engine }),
  target_limits: [{ host: "shop.example.com", max_request_rate: 45_000, expires_at: "2027-01-31T00:00:00.000Z" }],
  max_request_bytes: 2_097_152,
  max_workflows: 32,
  max_secrets: 16,
  active_runs: 0,
  active_rps: 0,
  baselines: [],
  windows: [],
  runs: [],
  schedules: [],
  ledger: [],
})

/** Run `command` against the service. */
export async function cloudService(engine: "blood" | undefined, command: string[]) {
  const asked: string[] = []
  const bodies: Array<Record<string, any>> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url)
      asked.push(`${request.method} ${pathname}`)
      if (pathname === "/me") return Response.json(me(engine))
      if (request.method !== "POST" || pathname !== "/runs")
        return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
      bodies.push((await request.json()) as Record<string, any>)
      return Response.json(
        {
          id: "run_1",
          status: "starting",
          price: 1,
          refunded: 0,
          tags: [],
          summary: null,
          error: null,
          status_url: `${origin}/runs/run_1`,
          report_url: `${origin}/reports/run_1`,
        },
        { status: 202 },
      )
    },
  })
  try {
    const child = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CAPACITYLAB_API_URL: `http://localhost:${server.port}`, CAPACITYLAB_KEY: "cl_test_key" },
    })
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
    return { err, code, asked, bodies }
  } finally {
    server.stop(true)
  }
}
