// Версии CLI capacitylab-load: какую советовать (заголовок в каждом ответе) и ниже какой отказывать.
// Выпуск CLI: деплой main сам назначает версию и публикует архив (scripts/deploy-release.sh).
import { HttpError } from "./http"

import { CLI_LATEST_HEADER, CLI_VERSION_HEADER, CLI_UPDATE, CLI_INSTALL, compareVersions } from "../shared/cli-version"

export { CLI_INSTALL, CLI_UPDATE } from "../shared/cli-version"

/** Отказ 426, если CLI назвал версию ниже минимальной. Без заголовка (curl, старые CLI) не отказываем. */
export function cliOutdated(request: Request, env: Pick<Env, "CLI_MIN_VERSION">): HttpError | undefined {
  const sent = request.headers.get(CLI_VERSION_HEADER)
  if (sent === null || !env.CLI_MIN_VERSION) return undefined
  const order = compareVersions(sent, env.CLI_MIN_VERSION)
  if (order === undefined || order >= 0) return undefined
  return new HttpError(
    426,
    "cli_outdated",
    `capacitylab-load ${sent} is outdated: version ${env.CLI_MIN_VERSION} or later is required. Update: ${CLI_UPDATE}`,
    { minimum: env.CLI_MIN_VERSION, install: CLI_INSTALL, update: CLI_UPDATE },
  )
}

/** Добавить к ответу последнюю версию CLI, чтобы CLI предложил обновиться. */
export function withCliHeaders(response: Response, env: Pick<Env, "CLI_LATEST_VERSION">): Response {
  if (!env.CLI_LATEST_VERSION) return response
  const out = new Response(response.body, response)
  out.headers.set(CLI_LATEST_HEADER, env.CLI_LATEST_VERSION)
  return out
}
