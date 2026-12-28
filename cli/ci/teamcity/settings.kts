// Load test with CapacityLab. Every run is charged: the configuration has no trigger, start it by hand.
// env.CAPACITYLAB_KEY and the secrets {{folder}}/ declares: parameters of the type "Password".
// Do not build pull requests from forks with it: they must not see the secrets.
import jetbrains.buildServer.configs.kotlin.*
import jetbrains.buildServer.configs.kotlin.buildFeatures.xmlReport
import jetbrains.buildServer.configs.kotlin.buildFeatures.XmlReport
import jetbrains.buildServer.configs.kotlin.buildSteps.script

version = "2024.03"

project { buildType(LoadTest) }

object LoadTest : BuildType({
    name = "Load test"
    maxRunningBuilds = 1 // one run against the stand at a time
    artifactRules = "capacitylab.md\ncapacitylab.json"
    params {
        text("env.LOAD_PROFILE", "release", label = "A profile of {{folder}}/")
        password("env.CAPACITYLAB_KEY", "", label = "Key of the service")
    }
    vcs { root(DslContext.settingsRoot) }
    steps {
        script {
            name = "Load test"
            // exec: a stopped build reaches the CLI, and it stops the run.
            scriptContent = """
                set -eu
                curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh -s -- --version {{version}}
                exec "${'$'}HOME/.local/bin/capacitylab-load" run ./{{folder}} --cloud --profile "${'$'}LOAD_PROFILE" \
                  --tag "${'$'}BUILD_VCS_NUMBER" --wait-for-slot 30m \
                  --markdown capacitylab.md --summary capacitylab.json --junit capacitylab.xml
            """.trimIndent()
        }
    }
    features { xmlReport { reportType = XmlReport.XmlReportType.JUNIT; rules = "capacitylab.xml" } }
    failureConditions { executionTimeoutMin = 120 } // longer than the run and the wait for its slot
})
