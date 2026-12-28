// Текстовые ресурсы, которые Bun встраивает в CLI при сборке (`with { type: "text" }`).
declare module "*.css" {
  const text: string
  export default text
}
declare module "*.md" {
  const text: string
  export default text
}
declare module "*.yml" {
  const text: string
  export default text
}
declare module "*.Jenkinsfile" {
  const text: string
  export default text
}
declare module "*.kts" {
  const text: string
  export default text
}
declare module "*.arazzo.yaml" {
  const text: string
  export default text
}

declare module "*/report-view.js" {
  const source: string
  export default source
}
