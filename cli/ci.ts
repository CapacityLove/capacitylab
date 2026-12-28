// `init --ci`: a ready job for a CI system, in the place that system looks for it. An existing file is never touched.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Result } from "effect"
import AZURE from "./ci/azure/azure-pipelines-load.yml" with { type: "text" }
import CIRCLECI from "./ci/circleci/config.yml" with { type: "text" }
import CODEBUILD from "./ci/codebuild/buildspec.load.yml" with { type: "text" }
import GITHUB from "./ci/github/load-test.yml" with { type: "text" }
import GITLAB from "./ci/gitlab/capacitylab-load.gitlab-ci.yml" with { type: "text" }
import JENKINS from "./ci/jenkins/load-test.Jenkinsfile" with { type: "text" }
import TEAMCITY from "./ci/teamcity/settings.kts" with { type: "text" }

/** Where the file goes in the project, its text, and what is left to do by hand. */
export const CI_RECIPES = {
  github: {
    path: ".github/workflows/load-test.yml",
    text: GITHUB,
    next: "add the secret CAPACITYLAB_KEY, then Actions → Load test → Run workflow",
  },
  gitlab: {
    path: "capacitylab-load.gitlab-ci.yml",
    text: GITLAB,
    next: "include it from .gitlab-ci.yml, add the masked variable CAPACITYLAB_KEY, then start the manual job",
  },
  jenkins: {
    path: "load-test.Jenkinsfile",
    text: JENKINS,
    next: "add the credential capacitylab-key and a pipeline with this Script Path, then build it",
  },
  azure: {
    path: "azure-pipelines-load.yml",
    text: AZURE,
    next: "create a pipeline from the file and its secret variable CAPACITYLAB_KEY, then run it",
  },
  circleci: {
    path: ".circleci/config.yml",
    text: CIRCLECI,
    next: "create the context load-test with CAPACITYLAB_KEY, then Trigger Pipeline with load-test: true",
  },
  teamcity: {
    path: ".teamcity/settings.kts",
    text: TEAMCITY,
    next: "turn on versioned settings, set the password parameter env.CAPACITYLAB_KEY, then run the configuration",
  },
  codebuild: {
    path: "buildspec.load.yml",
    text: CODEBUILD,
    next: "create a project with this buildspec and the secret capacitylab, then start a build",
  },
} as const
export type CiSystem = keyof typeof CI_RECIPES
export const CI_SYSTEMS = Object.keys(CI_RECIPES) as [CiSystem, ...CiSystem[]]

export const recipeText = (system: CiSystem, folder: string, version: string): string =>
  CI_RECIPES[system].text.replaceAll("{{folder}}", () => folder).replaceAll("{{version}}", version)

/** Writes the recipe under `root`; the failure says why nothing was written. */
export function writeRecipe(
  root: string,
  system: CiSystem,
  folder: string,
  version: string,
): Result.Result<string, string> {
  const { path } = CI_RECIPES[system]
  const file = resolve(root, path)
  if (existsSync(file))
    return Result.fail(
      `${path} is there already: it was not changed. Move it away, or copy the job by hand from https://capacitylab.dev/docs/ci.md`,
    )
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, recipeText(system, folder, version), { flag: "wx" })
  return Result.succeed(path)
}
