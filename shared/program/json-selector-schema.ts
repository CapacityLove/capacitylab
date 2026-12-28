import { Schema } from "effect"
import {
  FORM_CHOICES,
  FORM_PARTS,
  jsonSelectorIssues,
  outputSelectorIssues,
  PLAIN_TRANSFORMS,
  URL_PARTS,
} from "./json-selection"

const selectorType = [
  Schema.Literals(["jsonpath", "jsonpointer", "jmespath", "xpath", "regex", "between", "css"]),
  Schema.Struct({ type: Schema.Literal("jsonpath"), version: Schema.Literal("rfc9535") }),
  Schema.Struct({ type: Schema.Literal("jsonpointer"), version: Schema.Literal("rfc6901") }),
  Schema.Struct({
    type: Schema.Literal("xpath"),
    version: Schema.Literals(["xpath-31", "xpath-30", "xpath-20", "xpath-10"]),
  }),
] as const
/** Which of the found values: `first`, `last`, a number from 0, `random`, `all`, `count` or a sample in page order. */
const matchSchema = Schema.Union([
  Schema.Literals(["first", "last", "random", "all", "count"]),
  Schema.Finite,
  Schema.Struct({ sample: Schema.Finite, min: Schema.optionalKey(Schema.Finite) }),
])
const selectorFields = {
  match: Schema.optionalKey(matchSchema),
  group: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  groups: Schema.optionalKey(Schema.Literal("object")),
  template: Schema.optionalKey(Schema.String),
  flags: Schema.optionalKey(Schema.String),
  take: Schema.optionalKey(Schema.String),
  namespaces: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  parse: Schema.optionalKey(Schema.Literals(["html", "xml"])),
}
const selectorSchema = Schema.Union([Schema.String, Schema.Struct({ left: Schema.String, right: Schema.String })])
const noIssues = (issues: readonly string[]) => issues.length === 0 || issues.join("; ")

export const jsonSelectorSchema = Schema.Struct({
  context: Schema.String,
  selector: selectorSchema,
  type: Schema.Union(selectorType),
  ...selectorFields,
}).check(Schema.makeFilter((value) => noIssues(jsonSelectorIssues(value))))

const transformSchema = Schema.Union([
  Schema.Literals(PLAIN_TRANSFORMS),
  Schema.Struct({ slice: Schema.Union([Schema.Tuple([Schema.Finite]), Schema.Tuple([Schema.Finite, Schema.Finite])]) }),
  Schema.Struct({ join: Schema.String }),
  Schema.Struct({ replace: Schema.Tuple([Schema.String, Schema.String]) }),
  Schema.Struct({ url: Schema.Union([Schema.Literals(URL_PARTS), Schema.Struct({ param: Schema.String })]) }),
])

/** A step output written as an object: a selector or a plain reference, with `default` and `required`. */
export const outputSelectorSchema = Schema.Struct({
  context: Schema.String,
  selector: Schema.optionalKey(selectorSchema),
  type: Schema.Union([Schema.Literals(["value", "form", "links"]), ...selectorType]),
  ...selectorFields,
  part: Schema.optionalKey(Schema.Literals([...FORM_PARTS, "whole"])),
  submit: Schema.optionalKey(Schema.String),
  choose: Schema.optionalKey(Schema.Literals(FORM_CHOICES)),
  transform: Schema.optionalKey(Schema.Array(transformSchema)),
  /** `$cookies.<name>` only: the operation whose address the cookie is for. */
  operation: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Json),
  required: Schema.optionalKey(Schema.Boolean),
}).check(Schema.makeFilter((value) => noIssues(outputSelectorIssues(value))))
