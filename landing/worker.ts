// Файлы выпусков CLI из R2: `/cli/latest.json` и `/cli/<версия>/…`. Остальной сайт — статика без этого кода
// (`run_worker_first` в wrangler.jsonc).
type Env = { readonly ASSETS: Fetcher; readonly RELEASES: R2Bucket }

const RELEASE = /^\/(cli\/(?:latest\.json|\d+\.\d+\.\d+\/[A-Za-z0-9._-]+))$/u

const typeOf = (key: string) => {
  if (key.endsWith(".json")) return "application/json"
  return key.includes("SHA256SUMS") ? "text/plain; charset=utf-8" : "application/octet-stream"
}

export default {
  async fetch(request, env) {
    const key = RELEASE.exec(new URL(request.url).pathname)?.[1]
    if (key === undefined) return env.ASSETS.fetch(request)
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } })
    const object = await env.RELEASES.get(key)
    if (object === null) return new Response("No such release file.\n", { status: 404 })
    return new Response(request.method === "HEAD" ? null : object.body, {
      headers: {
        "content-type": typeOf(key),
        "content-length": String(object.size),
        etag: object.httpEtag,
        // Опубликованная версия не меняется; какая из них последняя — меняется.
        "cache-control": key === "cli/latest.json" ? "public, max-age=60" : "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    })
  },
} satisfies ExportedHandler<Env>
