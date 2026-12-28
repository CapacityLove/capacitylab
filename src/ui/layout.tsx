// Оболочка страниц кабинета: семантический HTML и дизайн-система public/ui.css (токены CapacityLabDS, задача 12 ssr-cabinet).
import type { Child } from "hono/jsx"
import type { Lang } from "./i18n"
import { Journey, Nav, type ShellView } from "./nav"

/** Дизайн-система кабинета: токены CapacityLabDS и стили элементов (public/ui.css). */
export const UI_CSS = "/ui.css"
export const DATASTAR_JS = "/vendor/datastar-1.0.5.js"
/** Перезагрузка после 401, панель и формы: public/cabinet.js. */
export const CABINET_JS = "/cabinet.js"

/**
 * Предзагрузка по наведению (Speculation Rules): курсор задержался на ссылке кабинета — браузер уже
 * запрашивает страницу, к клику она готова. Только GET-ссылки `/account/*`: действия в кабинете — формы POST.
 * Браузеры без поддержки правило пропускают. CSP разрешает его словом 'inline-speculation-rules'.
 */
export const SPECULATION_RULES = JSON.stringify({
  prefetch: [{ where: { href_matches: "/account/*" }, eagerness: "moderate" }],
})

/** Свои стили — только для графиков и пометок состояния. */

export type LayoutMode = "cabinet" | "shared-live" | "shared-static"

/** Страница кабинета или изолированная публичная страница (`mode`). */
export function Layout(props: {
  lang: Lang
  title: string
  shell?: ShellView
  mode?: LayoutMode
  head?: Child
  children?: Child
}) {
  const mode = props.mode ?? "cabinet"
  const shell = mode === "cabinet" ? props.shell : undefined
  return (
    <html lang={props.lang} data-theme={shell?.theme === "light" || shell?.theme === "dark" ? shell.theme : undefined}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <title>{props.title} · CapacityLab</title>
        <link rel="stylesheet" href={UI_CSS} />
        {mode !== "shared-static" ? <script type="module" src={DATASTAR_JS} /> : null}
        {mode === "cabinet" ? <script type="module" src={CABINET_JS} /> : null}
        {mode === "cabinet" && shell !== undefined ? (
          <script type="speculationrules" dangerouslySetInnerHTML={{ __html: SPECULATION_RULES }} />
        ) : null}
        {props.head}
      </head>
      <body>
        {shell === undefined ? (
          <main>{props.children}</main>
        ) : (
          <div class="shell">
            <Nav lang={props.lang} shell={shell} />
            <main>
              {shell.journey === null ? null : <Journey lang={props.lang} steps={shell.journey} />}
              {props.children}
            </main>
          </div>
        )}
      </body>
    </html>
  )
}

/** Документ целиком: doctype и HTML, который уже экранировал hono/jsx. */
export const page = (node: Child): string => `<!doctype html>${String(node)}`
