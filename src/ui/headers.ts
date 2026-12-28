/** Куда уходят формы кабинета: свой адрес, а кнопка «Пополнить» перенаправляет на страницу оплаты Polar. */
const FORM_ACTION = "'self' https://polar.sh https://*.polar.sh"

// Заголовки HTML-страниц кабинета. Datastar вычисляет выражения через Function(): отсюда 'unsafe-eval' — только
// на страницах кабинета, и данные клиента никогда не попадают в атрибуты data-* (design ssr-cabinet).
export const CABINET_CSP = `default-src 'none'; script-src 'self' 'unsafe-eval' 'inline-speculation-rules'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action ${FORM_ACTION}; frame-ancestors 'none'`

/** CSP страницы инвайта (`/i/:token`): без скриптов, формы — только на свой адрес. */
export const INVITE_CSP =
  "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

/** CSP для идущего расшаренного прогона (`/s/:token`): только Datastar и SSE, без входа и форм. */
export const SHARED_LIVE_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** CSP для завершённого расшаренного прогона, `/s/:token/report` и `404`: ни одного скрипта и запроса. */
export const SHARED_STATIC_CSP =
  "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export const htmlHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "content-security-policy": CABINET_CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  ...extra,
})

/** CSP страниц с формой входа: без скриптов; формы Google и GitHub уходят перенаправлением к ним. */
const SIGN_IN_CSP =
  "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com https://github.com; frame-ancestors 'none'"

export const signInHeaders = (): Record<string, string> => htmlHeaders({ "content-security-policy": SIGN_IN_CSP })

/** Заголовки публичных HTML-страниц `/s/:token` и `/s/:token/report` (включая `404`). */
export const sharedHeaders = (live: boolean): Record<string, string> => ({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "content-security-policy": live ? SHARED_LIVE_CSP : SHARED_STATIC_CSP,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  vary: "Accept-Language",
})

/** Заголовки SSE-потока `/s/:token/live`. */
export const SHARED_SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
}
