// Версии CLI capacitylab-load: заголовки и сравнение x.y.z, общие для Worker и CLI.

/** Installs the CLI and its engine, or updates them: install.sh of the latest release. */
export const CLI_INSTALL =
  "curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh"
export const CLI_UPDATE = CLI_INSTALL
/** CLI называет свою версию этим заголовком; curl и прочие клиенты его не шлют. */
export const CLI_VERSION_HEADER = "x-capacitylab-cli"
/** Каждый ответ API называет этим заголовком последнюю версию CLI. */
export const CLI_LATEST_HEADER = "x-capacitylab-cli-latest"

/** Версия в форме x.y.z. */
export const isVersion = (version: string): boolean => parts(version) !== undefined

const parts = (version: string): [number, number, number] | undefined => {
  const match = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/u.exec(version.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

/** Сравнить версии x.y.z: <0, 0, >0; undefined, если одна из них не в этом формате. */
export function compareVersions(a: string, b: string): number | undefined {
  const left = parts(a)
  const right = parts(b)
  if (left === undefined || right === undefined) return undefined
  for (let index = 0; index < 3; index++) {
    if (left[index]! !== right[index]!) return left[index]! - right[index]!
  }
  return 0
}
