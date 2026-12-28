// Импорт файла строкой через Vite (`?raw`): тесты читают SQL миграций.
declare module "*?raw" {
  const text: string
  export default text
}
