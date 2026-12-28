import { Schema } from "effect"

/** The longest HTTP header name a Workload, an Arazzo step or a secret placement may use. */
const httpHeaderNameMaxLength = 80
/** An RFC 9110 field-name token. */
const httpHeaderNameToken = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u

/** An HTTP header name: one token of at most {@link httpHeaderNameMaxLength} characters. */
export const httpHeaderNameSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(httpHeaderNameMaxLength),
  Schema.isPattern(httpHeaderNameToken),
)

/** Whether `name` is an HTTP header name, for text read before it is decoded. */
export const isHttpHeaderName = (name: string): boolean =>
  httpHeaderNameToken.test(name) && name.length <= httpHeaderNameMaxLength
