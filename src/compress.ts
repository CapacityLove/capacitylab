/**
 * Сжатие HTML в самом Worker. HTML уходит с `no-transform`: иначе Cloudflare вставляет в страницу маячок
 * Web Analytics, который CSP кабинета блокирует с ошибкой в консоли. `no-transform` запрещает и сжатие
 * на стороне Cloudflare, поэтому кодировку выбираем здесь: заголовок `content-encoding` при
 * `encodeBody: "automatic"` (умолчание) велит рантайму сжать тело самому.
 */
export function compressedHtml(request: Request, response: Response): Response {
  const type = response.headers.get("content-type") ?? ""
  if (!type.startsWith("text/html")) return response
  const cacheControl = response.headers.get("cache-control")
  // Любой HTML — с no-transform, даже если страница задала свой cache-control (поиск с ETag).
  const transformable = cacheControl === null || !/\bno-transform\b/i.test(cacheControl)
  const encoding =
    response.body === null || response.headers.has("content-encoding")
      ? null
      : encodingOf(request.headers.get("accept-encoding") ?? "")
  if (!transformable && encoding === null) return response
  const headers = new Headers(response.headers)
  if (transformable)
    headers.set("cache-control", cacheControl === null ? "no-transform" : `${cacheControl}, no-transform`)
  if (encoding !== null) {
    headers.set("content-encoding", encoding)
    headers.append("vary", "accept-encoding")
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** br, иначе gzip; кодировка с `q=0` не считается принятой. */
export function encodingOf(accept: string): "br" | "gzip" | null {
  const accepted = new Set(
    accept
      .split(",")
      .map((part) => part.trim().toLowerCase().split(";"))
      .filter(([, ...params]) => !params.some((p) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(p)))
      .map(([name]) => name!.trim()),
  )
  return accepted.has("br") ? "br" : accepted.has("gzip") ? "gzip" : null
}
