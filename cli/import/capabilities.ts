/**
 * Чужие возможности. Одна строка — одна возможность: какой записью отчёта становится чужой элемент, пока её в LOAD/ нет.
 * Возможность появилась — у строки добавляется `write`, и «потеряно» становится «перенесено»; конвертеры не меняются.
 * `write` вернул undefined — именно этот случай перенести нельзя, и запись остаётся.
 *
 * Что возвращает `write(detail)`, решает место строки (`at`):
 * - `value` — выражение: `"$vars.host"`;
 * - `step` — поля шага: `{"x-capacitylab-load": {redirects: {max: 5}}}`;
 * - `block` — настройки шага, в котором лежат `steps`: `{repeat: 3}`;
 * - `output` — выход шага: `"$response.body#/a"` или селектор;
 * - `check` — `{criterion: "…"}`, `{check: {…}}` или `{checks: […]}` блока `checks`, `{statuses}` и `{excluded}` шага;
 * - `document` — поля блока `x-capacitylab-load` документа.
 */
import { Schema } from "effect"
import { allowHostsSchema } from "../../shared/program/allow-hosts.js"
import { authoredAuthSchema } from "../../shared/program/http-settings.js"
import { authoredDnsSchema, authoredHostsSchema } from "../../shared/program/network-settings.js"
import { xpathExpressionIssues } from "../../shared/program/xpath-expression.js"
import { cssSelectorIssues } from "../../shared/program/css-selector.js"
import { regexSelectorRefusal } from "../../shared/program/engine-regex.js"
import { jsonPathIssues } from "../../shared/program/json-selection.js"
import { requestCapSchema } from "../request-cap.js"
import { fakeType } from "./fake-names.js"

export type Detail = Readonly<Record<string, unknown>>
export type Capability = Readonly<{
  at: "value" | "step" | "block" | "output" | "check" | "document" | "none"
  /** Номер возможности в реестре. */
  needs?: string
  level: "lost" | "changed"
  code: string
  reason: string
  action: string
  /** Решение меняет смысл теста: нужен человек. */
  ask?: boolean
  write?: (detail: Detail) => unknown
}>

const PATTERN_MAX = 1024
const [LOWER, UPPER, DIGITS] = ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "0123456789"]
/** Наборы `charset` входа `string`; чужой набор пишется своими знаками. */
const CHARSETS: Readonly<Record<string, string>> = {
  alnum: `${UPPER}${LOWER}${DIGITS}`,
  alpha: `${UPPER}${LOWER}`,
  digits: DIGITS!,
  lower: LOWER!,
  upper: UPPER!,
  hex: `${DIGITS}abcdef`,
  unicode: "unicode",
}
/** Инструменты идут до 10–50 переходов, но машину движок считает на каждый: настоящие цепочки короче. */
export const REDIRECTS_MAX = 5
const LOAD = "x-capacitylab-load"
/** Выражение, которое берёт и движок; у остальных — undefined, и запись отчёта остаётся. */
export function patternOf(pattern: unknown, group?: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern === "" || pattern.length > PATTERN_MAX) return undefined
  return regexSelectorRefusal(pattern, group) === undefined ? pattern : undefined
}
const flagsOf = (flags: unknown) => [...new Set(String(flags ?? ""))].filter((flag) => "ism".includes(flag)).join("")
/** Текст как регулярное выражение RE2. */
export const quoted = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/gu, "\\$&")

function regexOutput({ pattern, group, flags, template, context }: Detail): unknown {
  const known = patternOf(pattern, group)
  // Шаблон JMeter из нескольких групп — склейка, которой у селектора нет.
  if (known === undefined || (typeof template === "string" && template !== "" && !/^\$\d+\$$/u.test(template)))
    return undefined
  const letters = flagsOf(flags)
  return {
    context: context ?? "$response.body",
    type: "regex",
    selector: known,
    group,
    ...(letters === "" ? {} : { flags: letters }),
  }
}

function sizeCheck({ operator, size, field }: Detail): unknown {
  // Размер ответа с заголовками движок не считает.
  if (typeof size !== "number" || size < 0 || (field !== undefined && !/response_data$/u.test(String(field))))
    return undefined
  const bounds: Readonly<Record<string, unknown>> = {
    "=": { equals: size },
    "!": { equals: size, not: true },
    ">": { min: size + 1 },
    ">=": { min: size },
    "<": size === 0 ? undefined : { max: size - 1 },
    "<=": { max: size },
  }
  const name = String(operator).replace(/^([=!])=*$/u, "$1")
  return bounds[name] === undefined ? undefined : { check: { kind: "body_size", ...(bounds[name] as object) } }
}

/** «Не» и «любая из»: тексты, выражения или статусы. */
function negatedCheck({ contains, strings, match, any, not, property, statuses }: Detail): unknown {
  if (Array.isArray(statuses))
    return statuses.every((status) => /^[1-5]\d\d$/u.test(String(status)))
      ? { excluded: statuses.map((status) => `!${String(status)}`) }
      : undefined
  if (typeof contains === "string") return { check: { kind: "text_contains", expected: contains, not: true } }
  if (typeof property === "string")
    return { check: { kind: "text_matches", on: `$fn.default($response.body#${property}, '')`, pattern: "^$" } }
  if (!Array.isArray(strings)) return undefined
  const branches = strings.map((text: string) => {
    if (match === "text") return { kind: "text_contains", expected: text }
    const pattern = match === "equals" ? quoted(text) : patternOf(text)
    if (pattern === undefined || pattern === "" || pattern.length > PATTERN_MAX) return undefined
    return { kind: "text_matches", pattern, ...(match === "search" ? {} : { mode: "full" }) }
  })
  if (branches.includes(undefined) || strings.some((text: string) => text === "" || text.length > 4096))
    return undefined
  const signed = branches.map((branch) => ({ ...branch!, ...(not === true ? { not: true } : {}) }))
  if (any === true && signed.length > 1) return signed.length > 10 ? undefined : { check: { any: signed } }
  return { checks: signed }
}

/** Проверка заголовка, адреса или тела целиком. */
function conditionCheck({ header, equals, field, strings, match }: Detail): unknown {
  if (typeof header === "string")
    return { check: { kind: "text_matches", on: `$response.header.${header}`, pattern: "^" } }
  if (Array.isArray(equals) && equals.length === 1 && equals[0] !== "" && quoted(equals[0]).length <= PATTERN_MAX)
    return { check: { kind: "text_matches", pattern: quoted(equals[0]), mode: "full" } }
  const on = /response_headers$/u.test(String(field))
    ? "$response.headers"
    : /sample_label$/u.test(String(field))
      ? "$response.url"
      : undefined
  if (on === undefined || !Array.isArray(strings)) return undefined
  const patterns = strings.map((text: string) => (match === "text" ? quoted(text) : patternOf(text)))
  if (patterns.some((pattern) => !pattern || pattern.length > PATTERN_MAX)) return undefined
  return {
    checks: patterns.map((pattern) => ({
      kind: "text_matches",
      on,
      pattern,
      ...(match === "full" ? { mode: "full" } : {}),
    })),
  }
}

/** Статусы, которые подходят под выражения JMeter: `2..`, `20[01]`. */
function matchingStatuses({ pattern }: Detail): unknown {
  const patterns = (Array.isArray(pattern) ? pattern : []).map((text) => patternOf(text))
  if (patterns.length === 0 || patterns.includes(undefined)) return undefined
  const tests = patterns.map((text) => new RegExp(text!, "u"))
  const statuses = Array.from({ length: 5 }, (_, index) => index + 1).flatMap((group) => {
    const all = Array.from({ length: 100 }, (_, code) => String(group * 100 + code))
    const fit = all.filter((status) => tests.every((test) => test.test(status)))
    return fit.length === all.length ? [`${group}xx`] : fit
  })
  return statuses.length === 0 || statuses.length > 20 ? undefined : { statuses }
}

export const CAPABILITIES = {
  // --- ход сценария ---
  group: {
    at: "block",
    needs: "metrics.groups",
    level: "changed",
    code: "group_flattened",
    reason: "a run reports at most 64 groups, nested at most 8 deep",
    action: "the steps are written without this group",
    write: ({ name }: Detail) => ({ group: name }),
  },
  loop: {
    at: "block",
    needs: "flow.repeat",
    level: "lost",
    code: "loop",
    reason: "this loop is too long to be written out step by step",
    action: "one pass is written; repeat the steps by hand or shorten the loop",
    ask: true,
    write: ({ times }: Detail) => ({ repeat: times }),
  },
  loop_unrolled: {
    at: "none",
    level: "changed",
    code: "loop_unrolled",
    reason:
      "the values of the passes are listed in the source or made up anew, and an input has one value in an iteration",
    action: "the passes are written out as separate steps: check their number",
  },
  loop_same_values: {
    at: "none",
    level: "changed",
    code: "loop_same_values",
    reason: "made-up values are the same in every pass of a loop: an input has one value in an iteration",
    action: "check that the application accepts them",
  },
  loop_limit: {
    at: "none",
    level: "changed",
    code: "loop_limit",
    reason: "a loop on a condition needs a limit, and the source has none",
    action: "a loop that reaches 1000 passes fails its step: lower `maxTimes` to what the application needs",
  },
  loop_each: {
    at: "block",
    needs: "flow.foreach-parallel",
    level: "lost",
    code: "loop",
    reason: "a loop over a list that is not known before the run",
    action: "one pass is written",
    ask: true,
    write: ({ list, as }: Detail) => ({ foreach: { in: list, as, to: 1000 } }),
  },
  loop_while: {
    at: "block",
    needs: "flow.while",
    level: "lost",
    code: "loop",
    reason: "the condition of the loop is a script or reads what is not carried over",
    action: "one pass is written: put the condition into `while` or `until` (load-format 3.17)",
    ask: true,
    write: ({ condition, until, times }: Detail) => ({
      [until === true ? "until" : "while"]: condition,
      maxTimes: times,
    }),
  },
  condition: {
    at: "block",
    needs: "flow.when",
    level: "lost",
    code: "condition",
    reason: "the condition is a script or reads what is not carried over",
    action: "its steps are switched off: put the condition into `when` (load-format 3.17) or enable them",
    ask: true,
    write: ({ condition }: Detail) => ({ when: condition }),
  },
  random_branch: {
    at: "block",
    needs: "flow.random-branch",
    level: "lost",
    code: "random_branch",
    reason: "a random choice has at most 32 branches",
    action: "the heaviest branch is on, the others are switched off: make workflows of them",
    ask: true,
    write: ({ rotate, branches }: Detail) => ({ ...(rotate === true ? { pick: "rotate" } : {}), choose: branches }),
  },
  parallel: {
    at: "block",
    needs: "flow.block",
    level: "changed",
    code: "parallel_serialized",
    reason: "parallel requests are sent one after another",
    action: "expect a longer iteration; --parallel sends them together",
    write: () => ({}),
  },
  shuffle: {
    at: "none",
    needs: "flow.shuffle",
    level: "lost",
    code: "controller",
    reason: "a random order of steps has no equivalent yet",
    action: "the steps keep their order",
  },
  during: {
    at: "block",
    needs: "flow.during",
    level: "lost",
    code: "loop",
    reason: "a loop for a period of time has no equivalent yet",
    action: "one pass is written",
    ask: true,
    write: ({ seconds }: Detail) => ({ during: `${String(seconds)}s` }),
  },
  limited_times: {
    at: "none",
    needs: "flow.limited-times",
    level: "lost",
    code: "controller",
    reason: "running a part a fixed number of times for each user has no equivalent yet",
    action: "the steps run in every iteration",
    ask: true,
  },
  once_only: {
    at: "none",
    needs: "flow.user-setup",
    level: "lost",
    code: "once_only",
    reason: "steps done once per user need a closed model, stand first in the scenario and outside other blocks",
    action: "they run in every iteration: move them to `userSetup` (load-format 4.3) or to `setup`",
    ask: true,
    write: ({ steps, values, cookies }: Detail) => ({
      user: {
        keep: cookies === true ? ["cookies"] : [],
        ...(Object.keys(values as object).length === 0 ? {} : { values }),
      },
      userSetup: { steps },
    }),
  },
  setup_once: {
    at: "none",
    needs: "flow.user-setup",
    level: "changed",
    code: "setup_once",
    reason: "setup and teardown run once per run here, not once per machine or thread",
    action: "check that one pass is enough",
  },
  critical_section: {
    at: "none",
    level: "lost",
    code: "controller",
    reason: "a lock between users has no equivalent",
    action: "the steps run without it",
    ask: true,
  },
  pause_distribution: {
    at: "none",
    level: "lost",
    code: "pause_distribution",
    reason: "the length of the pause is not understood",
    action: "write the pause by hand (load-format 3.15)",
  },
  script: {
    at: "none",
    level: "lost",
    code: "script",
    reason: "scripts are never executed or translated",
    action: "express it with outputs, inputs and criteria (load-format 3.6, 3.7, 4.1)",
    ask: true,
  },
  unsupported_element: {
    at: "none",
    level: "lost",
    code: "unsupported_element",
    reason: "this element has no equivalent",
    action: "drive it with its own tool",
    ask: true,
  },
  // --- значения ---
  vars: {
    at: "value",
    needs: "cli.params",
    level: "changed",
    code: "variable_inlined",
    reason: "the variable's value is written into the steps",
    action:
      "to change it from run to run, declare it under `variables` in README.md and write $vars.<name> (load-format 2)",
  },
  var_unset: {
    at: "value",
    needs: "cli.params",
    level: "changed",
    code: "variable_without_value",
    reason: "the variable has no value in the imported files",
    action: "the steps that use it are switched off: write the value and enable them",
    ask: true,
  },
  variable_scope: {
    at: "none",
    level: "lost",
    code: "variable_across_workflows",
    reason: "the value comes from a request of another scenario",
    action: "move both requests into one workflow, or the first into `setup`",
    ask: true,
  },
  user_number: {
    at: "value",
    needs: "data.user-state",
    level: "changed",
    code: "user_number_replaced",
    reason: "users have numbers only in a closed model",
    action: "the iteration number is used",
    write: () => "user",
  },
  random_string: {
    at: "value",
    needs: "data.random-string",
    level: "changed",
    code: "generator_replaced",
    reason: "a random string has 1 to 4096 characters",
    action: "a UUID is used: check the length the API accepts",
    write: ({ length, alphabet }: Detail) => {
      if (!Number.isInteger(length) || Number(length) < 1 || Number(length) > 4096) return undefined
      const set = String(alphabet ?? CHARSETS.alnum)
      const charset = Object.entries(CHARSETS).find(([, chars]) => chars === set)?.[0]
      if (charset === undefined && set.length > 1024) return undefined
      return { kind: "string", length, ...(charset === undefined ? { chars: set } : { charset }) }
    },
  },
  fake: {
    at: "value",
    needs: "data.fake",
    level: "lost",
    code: "fake_data",
    reason: "this kind of made-up data has no equivalent",
    action: "put values in a data table (load-format 5) and enable the steps",
    ask: true,
    write: ({ what }: Detail) => {
      const type = fakeType(String(what))
      return type === undefined ? undefined : { kind: "fake", type }
    },
  },
  counter: {
    at: "value",
    needs: "data.counter",
    level: "changed",
    code: "counter_replaced",
    reason: "a counter that goes down, starts over inside an iteration or passes 10^15 has no equivalent",
    action: "the iteration number is used",
    write: ({ start, step, end, pad, scope, closed }: Detail) => {
      const numbers = [start, step, end ?? 0].map(Number)
      const [from, by] = [numbers[0]!, numbers[1]!]
      const fits = numbers.every((number) => Number.isInteger(number) && Math.abs(number) <= 1e15)
      if (!fits || by <= 0 || (end !== undefined && Number(end) < from) || (pad !== undefined && from < 0))
        return undefined
      if (scope === "other" || (scope === "user" && closed !== true)) return undefined
      return {
        kind: "counter",
        start,
        step,
        ...(end === undefined ? {} : { max: end, onMax: "wrap" }),
        ...(pad === undefined ? {} : { pad }),
        ...(scope === undefined ? {} : { scope }),
      }
    },
  },
  literal_dollar: {
    at: "value",
    needs: "data.literal-escape",
    level: "lost",
    code: "literal_dollar",
    reason: "the text has ${ in a place where it would be read as code",
    action: "the step is switched off: put the value in a data table and enable it",
    write: ({ escaped }: Detail) => escaped,
  },
  unknown_expression: {
    at: "none",
    level: "lost",
    code: "expression",
    reason: "the expression is not understood",
    action: "the step is switched off: write its value (load-format 3.3)",
    ask: true,
  },
  // --- данные ---
  rows_unique: {
    at: "document",
    needs: "data.rows-unique",
    level: "changed",
    code: "rows_repeat",
    reason: "rows are taken again when the table ends; the source stops there",
    action: "add rows, or shorten the run",
    write: () => "once",
  },
  rows_per_user: {
    at: "none",
    needs: "data.rows-per-user",
    level: "changed",
    code: "rows_shared",
    reason: "a row of its own for each user needs a closed model, and a file read whole by each user has no equivalent",
    action: "check that a row may serve two users",
  },
  secret_table: {
    at: "none",
    needs: "auth.secret-table",
    level: "lost",
    code: "secret_column",
    reason: "a table cannot hold a different secret in each row",
    action: "give the test users one shared password (load-format 6) and enable the steps",
    ask: true,
  },
  load_all: {
    at: "none",
    level: "lost",
    code: "payload_load_all",
    reason: "a whole table as one variable has no equivalent",
    action: "read one row per iteration",
  },
  // --- запрос ---
  method: {
    at: "none",
    needs: "http.methods",
    level: "lost",
    code: "method",
    reason: "a request cannot be sent with this method",
    action: "the step is switched off",
    write: ({ method }: Detail) => ({ [LOAD]: { method } }),
  },
  redirects: {
    at: "step",
    needs: "http.redirects",
    level: "lost",
    code: "redirects",
    reason: "the source follows redirects, here a redirect is an answer of its own",
    action: "a step that gets a 3xx fails: expect that status and request the next page as a step",
    write: () => ({ [LOAD]: { redirects: { max: REDIRECTS_MAX } } }),
  },
  host_header: {
    at: "step",
    needs: "http.host-header",
    level: "lost",
    code: "host_header",
    reason: "a Host header is a known name with an optional port, one for the step",
    action: "the step is switched off: use the real name of the host",
    write: ({ host }: Detail) => (Schema.is(allowHostsSchema)([host]) ? { [LOAD]: { host } } : undefined),
  },
  body_binary: {
    at: "step",
    needs: "http.body-binary",
    level: "lost",
    code: "body_too_large",
    reason: "a text body above 64 KiB, or bytes under a text type, cannot be written",
    action: "the step is switched off: send the file as a multipart part or shorten the body",
    write: ({ file }: Detail) => ({ payload: { file } }),
  },
  multipart_files: {
    at: "none",
    needs: "http.multipart-files",
    level: "lost",
    code: "multipart_files",
    reason: "files in a form are not sent by the engine yet",
    action: "the step is switched off, its file is in data/: enable it when the engine sends files",
    write: () => true,
  },
  body_invalid_json: {
    at: "none",
    level: "lost",
    code: "body_invalid_json",
    reason: "the body is declared as JSON but is not valid JSON",
    action: "the step is switched off: correct the body and enable it",
  },
  file_missing: {
    at: "none",
    level: "lost",
    code: "file_missing",
    reason: "the file is not next to the source or below it",
    action: "put the file there and import again",
  },
  websocket_frames: {
    at: "none",
    level: "lost",
    code: "websocket_frames_missing",
    reason: "the recording holds no text messages of this session",
    action: "write the session by hand (load-format 3.13)",
    ask: true,
  },
  pattern_ignored: {
    at: "none",
    level: "changed",
    code: "pattern_ignored",
    reason: "a value that fits a regular expression is not made up",
    action: "write values the application accepts",
  },
  target_unknown: {
    at: "none",
    level: "changed",
    code: "target_unknown",
    reason: "the source does not say the address of the server",
    action: "pass it with --target",
  },
  curl_flag: {
    at: "none",
    level: "lost",
    code: "curl_flag",
    reason: "this flag of curl has no equivalent",
    action: "check whether the request works without it",
  },
  curl_glob: {
    at: "none",
    level: "lost",
    code: "curl_glob",
    reason: "a range in the address means several requests",
    action: "the step is switched off: read the values from a data table (load-format 5)",
  },
  connect_timeout: {
    at: "step",
    needs: "robustness.timeouts",
    level: "lost",
    code: "timeouts",
    reason: "a connect timeout is from 100ms to 60s here",
    action: "the step's own `timeout` covers the whole request",
    write: ({ ms }: Detail) =>
      typeof ms === "number" && ms >= 100 && ms <= 60_000
        ? { [LOAD]: { timeouts: { connect: `${ms}ms` } } }
        : undefined,
  },
  cookie_jar: {
    at: "step",
    needs: "http.cookie-jar-control",
    level: "lost",
    code: "cookie_jar",
    reason: "a jar of its own is not carried over, and a user keeps cookies only in a closed model",
    action: "log in inside the iteration, or see `cookies` and `user` (load-format 4.3)",
    write: ({ jar, keep, closed }: Detail) =>
      jar === false
        ? { [LOAD]: { cookies: "off" } }
        : keep === true && closed === true
          ? { user: { keep: ["cookies"] } }
          : undefined,
  },
  embedded_resources: {
    at: "step",
    needs: "http.embedded-resources",
    level: "lost",
    code: "embedded_resources",
    reason: "images, styles and scripts of a page are not requested",
    action: "add the ones your servers send as steps",
  },
  browser_cache: {
    at: "none",
    needs: "http.browser-cache",
    level: "lost",
    code: "browser_cache",
    reason: "a browser cache is not modelled",
    action: "remove the steps a browser would not repeat",
  },
  websocket_reply: {
    at: "none",
    level: "changed",
    code: "websocket_no_expect",
    reason: "the source does not say which answer a message waits for",
    action: "add `reply` to the messages (load-format 3.13)",
  },
  // --- вход и соединение ---
  auth_basic: {
    at: "step",
    level: "changed",
    code: "basic_pair_secret",
    reason: "the login and the password are kept as one secret",
    action:
      "the secret is the base64 of `login:password`; the new engine also takes them apart: `auth` (load-format 4.3)",
  },
  auth_digest: {
    at: "step",
    needs: "auth.digest",
    level: "lost",
    code: "auth_scheme",
    reason: "digest authentication is not supported yet",
    action: "use another way in on the test stand",
    ask: true,
    write: ({ username, secret }: Detail) => ({
      [LOAD]: { auth: { type: "digest", username, password: secret } },
    }),
  },
  auth_other: {
    at: "step",
    level: "lost",
    code: "auth_scheme",
    reason: "NTLM and Kerberos sign a connection, and a load generator does not hold them",
    action: "use another way in on the test stand",
    ask: true,
  },
  auth_oauth2: {
    at: "step",
    needs: "auth.oauth2-token",
    level: "lost",
    code: "auth_scheme",
    reason: "the generator takes a token by itself only with the grants client_credentials and password",
    action: "write `auth: {type: oauth2}` (load-format 4.3) or put a token into the secret",
    ask: true,
    write: ({ secret, password, username, settings }: Detail) => {
      const auth = {
        type: "oauth2",
        ...(settings as object),
        ...(secret === undefined ? {} : { clientSecret: secret }),
        ...(username === undefined ? {} : { username }),
        ...(password === undefined ? {} : { password }),
      }
      return Schema.is(authoredAuthSchema)(auth) ? { [LOAD]: { auth } } : undefined
    },
  },
  auth_aws: {
    at: "step",
    needs: "auth.aws-sigv4",
    level: "lost",
    code: "auth_scheme",
    reason: "the keys of an AWS signature are not imported",
    action: "write `auth: {type: aws-sigv4}` with the keys as secrets (load-format 4.3)",
    ask: true,
  },
  auth_jwt: {
    at: "step",
    needs: "auth.jwt",
    level: "lost",
    code: "auth_scheme",
    reason: "this token cannot be signed by the generator",
    action: "sign one token before the run and pass it as a secret",
    ask: true,
    write: ({ secret, settings }: Detail) => ({
      [LOAD]: { auth: { type: "jwt", ...(settings as object), key: secret } },
    }),
  },
  auth_signing: {
    at: "step",
    needs: "auth.request-signing",
    level: "lost",
    code: "auth_scheme",
    reason: "the signature is computed in code of the script",
    action: "write `sign` with the same message (load-format 4.3)",
    ask: true,
  },
  host_aliases: {
    at: "document",
    needs: "tls-net.host-aliases",
    level: "lost",
    code: "host_aliases",
    reason: "this rule for names has no equivalent",
    action: "write it by hand under `hosts` (load-format 4.3), or use a name that resolves publicly",
    write: ({ hosts }: Detail) => (Schema.is(authoredHostsSchema)(hosts) ? { hosts } : undefined),
  },
  custom_ca: {
    at: "document",
    needs: "tls-net.custom-ca",
    level: "lost",
    code: "custom_ca",
    reason: "an own certificate authority is not supported yet",
    action: "use a public certificate, or `--insecure` on staging",
  },
  mtls: {
    at: "document",
    needs: "tls-net.mtls",
    level: "lost",
    code: "mtls",
    reason: "client certificates are not supported yet",
    action: "open an address without them for the test",
    ask: true,
  },
  http_proxy: {
    at: "document",
    needs: "tls-net.http-proxy",
    level: "lost",
    code: "http_proxy",
    reason: "a proxy cannot be set",
    action: "the load goes straight to the target",
  },
  ip_family: {
    at: "document",
    needs: "tls-net.ip-family",
    level: "lost",
    code: "ip_family",
    reason: "a network interface or a source address cannot be chosen, and a run has one rule for DNS",
    action: "set `dns` by hand (load-format 4.3)",
    write: ({ dns }: Detail) => (Schema.is(authoredDnsSchema)(dns) ? { dns } : undefined),
  },
  // --- выходы ---
  extract_regex: {
    at: "output",
    needs: "extract.regex",
    level: "lost",
    code: "extractor",
    reason: "this regular expression has parts that RE2 does not know",
    action: "take it by a JSON Pointer, a header or XPath (load-format 3.6)",
    write: regexOutput,
  },
  extract_css: {
    at: "output",
    needs: "extract.css",
    level: "lost",
    code: "extractor",
    reason: "the CSS selector uses what the engine does not read",
    action: "rewrite the selector with the pseudo-classes of load-format 3.6",
    write: ({ selector, attribute }: Detail) =>
      cssSelectorIssues(String(selector)).length > 0
        ? undefined
        : {
            context: "$response.body",
            type: "css",
            selector: String(selector),
            ...(attribute === undefined || attribute === "" ? {} : { take: `attribute:${String(attribute)}` }),
          },
  },
  extract_xpath: {
    at: "output",
    needs: "extract.xpath",
    level: "lost",
    code: "extractor",
    reason: "the XPath uses what the engine does not read",
    action: "rewrite the path with the functions and axes of load-format 3.6",
    write: ({ selector }: Detail) =>
      xpathExpressionIssues(String(selector), []).length > 0
        ? undefined
        : { context: "$response.body", type: "xpath", selector: String(selector) },
  },
  extract_boundary: {
    at: "output",
    needs: "extract.regex",
    level: "lost",
    code: "extractor",
    reason: "the texts around the value are too long",
    action: "take it by a JSON Pointer, a header or XPath (load-format 3.6)",
    write: ({ left, right, context }: Detail) =>
      regexOutput({ pattern: `${quoted(String(left))}(.*?)${quoted(String(right))}`, group: 1, flags: "s", context }),
  },
  extract_jmespath: {
    at: "output",
    needs: "extract.jmespath",
    level: "lost",
    code: "extractor",
    reason: "JMESPath is not supported",
    action: "take it by a JSON Pointer",
  },
  extract_jsonpath: {
    at: "output",
    needs: "extract.match-selection",
    level: "lost",
    code: "extractor",
    reason: "this JSONPath is not one of RFC 9535",
    action: "rewrite the path (load-format 3.6)",
    write: ({ path }: Detail) =>
      typeof path === "string" && jsonPathIssues(path).length === 0
        ? { context: "$response.body", type: "jsonpath", selector: path, match: "first" }
        : undefined,
  },
  extract_cookie: {
    at: "output",
    needs: "extract.cookie",
    level: "lost",
    code: "extractor",
    reason: "a cookie's value is not an output yet",
    action: "the cookie jar sends it by itself on later steps",
    write: ({ name }: Detail) => `$response.cookie.${String(name)}`,
  },
  // --- проверки ---
  status_assumed: {
    at: "none",
    level: "changed",
    code: "status_assumed",
    reason: "the source does not name the expected status",
    action: "200, 201, 202 and 204 are accepted: name the right ones",
  },
  status_range: {
    at: "check",
    needs: "check.status-ranges",
    level: "lost",
    code: "check",
    reason: "this set of statuses cannot be written",
    action: "write it in `expectedStatuses` of the step (load-format 4.3)",
    write: matchingStatuses,
  },
  check_response_time: {
    at: "check",
    needs: "check.response-time",
    level: "lost",
    code: "check",
    reason: "the time limit is not a number from 1ms to 10m",
    action: "use the SLO or the step's `timeout`",
    write: ({ maxMs }: Detail) =>
      typeof maxMs === "number" && maxMs >= 1 && maxMs <= 600_000
        ? { check: { kind: "duration", max: `${Math.round(maxMs)}ms` } }
        : undefined,
  },
  check_regex: {
    at: "check",
    needs: "check.regex",
    level: "lost",
    code: "check",
    reason: "this regular expression has parts that RE2 does not know",
    action: "use a text the answer contains (load-format 4.2)",
    write: ({ pattern, mode }: Detail) => {
      const known = patternOf(pattern)
      return known === undefined
        ? undefined
        : { check: { kind: "text_matches", pattern: known, ...(mode === "full" ? { mode } : {}) } }
    },
  },
  check_negate: {
    at: "check",
    needs: "check.negate-any",
    level: "lost",
    code: "check",
    reason: "this «not» or «any of» check cannot be written",
    action: "check what the answer must contain",
    write: negatedCheck,
  },
  check_content_type: {
    at: "check",
    needs: "check.content-type",
    level: "lost",
    code: "check",
    reason: "the type is not `type/subtype`",
    action: "use a criterion on $response.header.Content-Type",
    write: ({ contentType }: Detail) => {
      const type = String(contentType).split(";")[0]!.trim()
      return /^(?:json|[\w!#$&^.+-]+\/[\w!#$&^.+-]+)$/u.test(type)
        ? { check: { kind: "content_type", expected: type } }
        : undefined
    },
  },
  check_size: {
    at: "check",
    needs: "check.body-size",
    level: "lost",
    code: "check",
    reason: "only the size of the body can be checked, without its headers",
    action: "measure the body and write `body_size` (load-format 4.2)",
    write: sizeCheck,
  },
  check_xml: {
    at: "check",
    needs: "check.xml",
    level: "lost",
    code: "check",
    reason: "XML answers are not parsed",
    action: "use a text the answer contains (load-format 4.2)",
  },
  check_hash: {
    at: "check",
    needs: "check.body-hash",
    level: "lost",
    code: "check",
    reason: "only sha256 of the answer can be checked",
    action: "use `body_sha256_equals` (load-format 4.2)",
  },
  check_cdn: {
    at: "check",
    needs: "check.cdn-hit",
    level: "lost",
    code: "check",
    reason: "CDN hits are not a check yet",
    action: "read the CDN's own report",
    write: ({ hit }: Detail) => ({ check: { kind: "cache", expected: hit === true ? "hit" : "miss" } }),
  },
  check_condition: {
    at: "check",
    needs: "check.compound",
    level: "lost",
    code: "check",
    reason: "this check has no equivalent",
    action: "write it as a check or a criterion (load-format 3.7, 4.2)",
    write: conditionCheck,
  },
  check_scope: {
    at: "none",
    level: "lost",
    code: "subsample_scope",
    reason: "embedded and redirected requests are not checked apart",
    action: "check the step that sends the request",
  },
  // --- нагрузка ---
  load_missing: {
    at: "none",
    level: "changed",
    code: "load_missing",
    reason: "the source does not say how much load to send",
    action: "1 iteration/s is written: set `nominalRate` and profiles, or run --smoke",
    ask: true,
  },
  step_jump: {
    at: "document",
    needs: "load-model.step-jump",
    level: "changed",
    code: "step_became_ramp",
    reason: "a ramp that follows a jump starts a second later",
    action: "nothing, if the difference does not matter",
    write: ({ to, seconds }: Detail) => `=${String(to)}:${String(seconds)}s`,
  },
  closed_stages: {
    at: "document",
    needs: "load-model.closed-stages",
    level: "lost",
    code: "closed_stages",
    reason: "the users change in more than 64 stages",
    action: "the highest level is kept for its whole time",
    ask: true,
    write: ({ start, steps }: Detail) => ({ startUsers: start, users: steps }),
  },
  iteration_budget: {
    at: "document",
    needs: "load-model.iteration-budget",
    level: "lost",
    code: "iteration_budget",
    reason: "a run of a set number of iterations is not supported yet",
    action: "use --smoke, or a rate and a duration",
    ask: true,
    write: ({ total, perUser }: Detail) =>
      total === undefined ? { iterationsPerUser: perUser } : { iterations: total },
  },
  count_over_window: {
    at: "document",
    needs: "load-model.count-over-window",
    level: "changed",
    code: "count_became_rate",
    reason: "among other phases a number of arrivals is written as a rate",
    action: "check the rate",
    write: ({ count, seconds }: Detail) => ({ iterations: count, over: `${String(seconds)}s` }),
  },
  independent_schedules: {
    at: "document",
    needs: "load-model.independent-schedules",
    level: "changed",
    code: "scenarios_split",
    reason: "scenarios with schedules of their own do not run together yet",
    action: "each has its own profile: run it with --profile and --workflow",
    ask: true,
  },
  start_time: {
    at: "document",
    needs: "load-model.independent-schedules",
    level: "lost",
    code: "start_time",
    reason: "a scenario cannot start later than the run yet",
    action: "the profile starts at once",
  },
  sequential_scenarios: {
    at: "document",
    needs: "load-model.sequential-scenarios",
    level: "lost",
    code: "sequential_scenarios",
    reason: "scenarios do not run one after another yet",
    action: "run their profiles in turn",
  },
  live_control: {
    at: "none",
    needs: "load-model.live-control",
    level: "lost",
    code: "live_control",
    reason: "the load cannot be changed during the run",
    action: "use a staircase of stages",
  },
  graceful_stop: {
    at: "document",
    needs: "load-model.graceful-stop",
    level: "changed",
    code: "graceful_stop",
    reason: "running iterations get another time to finish here",
    action: "set `drain` of the profile if iterations are longer",
    write: ({ seconds }: Detail) => ({ drain: `${seconds}s` }),
  },
  request_rate_cap: {
    at: "document",
    needs: "load-model.request-rate-cap",
    level: "lost",
    code: "request_rate_cap",
    reason: "this ceiling in requests per second has no place here",
    action: "lower the iteration rate",
    write: ({ rps }: Detail) => (Schema.is(requestCapSchema)([{ rps }]) ? { requestCap: [{ rps }] } : undefined),
  },
  pacing: {
    at: "document",
    needs: "load-model.pacing",
    level: "lost",
    code: "pacing",
    reason: "only a closed model has a minimum iteration time, one for the whole folder",
    action: "add a pause",
    write: ({ seconds }: Detail) => ({ pace: `${Math.max(1, Math.round((seconds as number) * 1000))}ms` }),
  },
  rate_from_requests: {
    at: "document",
    needs: "load-model.rate-in-requests",
    level: "changed",
    code: "rate_from_requests",
    reason: "rates here count iterations, not requests",
    action: "the rate is divided by the requests of one iteration",
  },
  // --- цели и пороги ---
  slo_metric: {
    at: "document",
    needs: "slo.any-metric",
    level: "lost",
    code: "threshold",
    reason: "this metric cannot be a target yet",
    action: "read it in the report",
  },
  slo_checks: {
    at: "document",
    needs: "check.slo",
    level: "lost",
    code: "threshold",
    reason: "a share of passed checks cannot be a target: here a failed check is an error",
    action: "use the share of errors",
  },
  slo_iteration_duration: {
    at: "document",
    needs: "slo.iteration-duration",
    level: "lost",
    code: "threshold",
    reason: "the time of a whole iteration cannot be a target yet",
    action: "read it in the report",
  },
  slo_custom_metric: {
    at: "document",
    needs: "metrics.custom",
    level: "lost",
    code: "threshold",
    reason: "own metrics are not collected yet",
    action: "read them in your monitoring",
  },
  slo_tag_filter: {
    at: "document",
    needs: "slo.tag-filter",
    level: "lost",
    code: "threshold",
    reason: "a target for some of the requests by a tag is not supported yet",
    action: "use `stop.when` with `workflows` or `operations` (load-format 7.1)",
  },
  slo_apdex: {
    at: "document",
    needs: "report.apdex",
    level: "lost",
    code: "threshold",
    reason: "the plugin's settings are not read",
    action: "write `x-capacitylab-load.apdex: {satisfied: 500ms, tolerated: 2s}`",
  },
  stop_delay: {
    at: "document",
    level: "lost",
    needs: "slo.stop-delay",
    code: "stop_delay",
    reason: "a delay is at most 1h",
    action: "`stop.window` sets how long a stage runs before it is judged",
    write: ({ seconds }: Detail) => ({ delay: `${String(seconds)}s` }),
  },
  failure_definition: {
    at: "none",
    level: "changed",
    code: "failure_definition",
    reason: "errors here also count failed checks, timeouts and broken connections",
    action: "check the threshold",
  },
  overflow_counted: {
    at: "none",
    level: "changed",
    code: "overflow_counted",
    reason: "iterations above the limit of users are reported as not sent, not skipped",
    action: "nothing",
  },
  // --- прочее ---
  environments: {
    at: "document",
    needs: "cli.environments",
    level: "lost",
    code: "environments",
    reason: "only addresses, secrets and phases of an environment are kept: other values are written into the steps",
    action: "write them by hand under `environments` or `variables` (load-format 7.9 and 2)",
  },
  socketio: {
    at: "none",
    needs: "streaming.socketio",
    level: "lost",
    code: "engine",
    reason: "the import does not write Socket.IO steps",
    action: "write the step by hand: x-capacitylab-load.socketio (load-format 4.3)",
    ask: true,
  },
  grpc: {
    at: "none",
    needs: "rpc.grpc-unary",
    level: "lost",
    code: "engine",
    reason: "only a plain call of a method with a known schema is carried over, without streams and reflection",
    action: "write the step by hand (`grpc`, load-format 4.3)",
    ask: true,
    write: ({ schema, ok, deadline }: Detail) => ({
      [LOAD]: {
        grpc: { schema, ...(ok === undefined ? {} : { ok }), ...(deadline === undefined ? {} : { deadline }) },
      },
    }),
  },
  browser: {
    at: "none",
    needs: "browser.steps",
    level: "lost",
    code: "engine",
    reason: "a real browser is not driven",
    action: "record its requests as HAR and import that",
    ask: true,
  },
  observability: {
    at: "document",
    level: "lost",
    code: "listener",
    reason: "the address of a metrics receiver is not taken from the source",
    action: "set up OTLP export (docs/otel.md)",
  },
} as const satisfies Readonly<Record<string, Capability>>

export type CapabilityId = keyof typeof CAPABILITIES
export type CapabilityTable = Readonly<Record<CapabilityId, Capability>>
/** Таблица как данные: тест подставляет строки с `write`. */
export const capabilityTable: CapabilityTable = CAPABILITIES
