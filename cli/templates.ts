// The folders `init` writes (authoring.templates). `{{app}}` is the one label they have; the example of load-format.md §9.6
// is the same text (cli/test/templates.test.ts).
import DEMO_README from "./templates/demo/README.md" with { type: "text" }
import DEMO_SCENARIO from "./templates/demo/scenario.arazzo.yaml" with { type: "text" }
import HOME_README from "./templates/home/README.md" with { type: "text" }
import HOME_SCENARIO from "./templates/home/scenario.arazzo.yaml" with { type: "text" }
import LOGIN_README from "./templates/rest-login/README.md" with { type: "text" }
import LOGIN_SCENARIO from "./templates/rest-login/scenario.arazzo.yaml" with { type: "text" }

export const DEFAULT_TEMPLATE = "home"

/** README.md and scenario.arazzo.yaml by template name. */
export const TEMPLATES: Readonly<Record<string, Readonly<{ description: string; readme: string; scenario: string }>>> =
  {
    home: { description: "One page, a staircase that finds its limit", readme: HOME_README, scenario: HOME_SCENARIO },
    "rest-login": {
      description: "POST /login with a secret, then GET /orders with its token; smoke and release profiles",
      readme: LOGIN_README,
      scenario: LOGIN_SCENARIO,
    },
    demo: {
      description: "A purchase in our training shop: a first run before your own stand is ready",
      readme: DEMO_README,
      scenario: DEMO_SCENARIO,
    },
  }

export const render = (text: string, app: string) => text.replaceAll("{{app}}", () => app)
