// Иконка Lucide строкой SVG: путь из src/ui/icons.ts, цвет — currentColor или `color`.
import { raw } from "hono/html"
import { ICONS, type IconName } from "./icons"

export function Icon(props: { name: IconName; size?: number; color?: string; label?: string }) {
  const size = props.size ?? 18
  const style = props.color === undefined ? "flex:none" : `flex:none;color:${props.color}`
  const cls = props.name === "loader-circle" ? ' class="spin"' : ""
  return raw(
    `<svg${cls} ${props.label === undefined ? 'aria-hidden="true"' : `role="img" aria-label="${props.label.replace(/[&"<>]/g, "")}"`} style="${style}" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[props.name]}</svg>`,
  )
}
