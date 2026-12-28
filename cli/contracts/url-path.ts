import { Schema } from "effect"
export const externalHttpPath = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2048),
  Schema.makeFilter(validateExternalHttpPath),
)
function validateExternalHttpPath(value: string): ReadonlyArray<Schema.FilterIssue> {
  const issues: Schema.FilterIssue[] = []
  if (!value.startsWith("/") || value.startsWith("//")) issues.push("Operation path must start with one '/'")
  if (value.includes("\\") || value.includes("#")) issues.push("Operation path cannot contain a backslash or fragment")
  const rawPath = value.split("?", 1)[0] ?? ""
  // Canonical operation paths are nonempty, with no repeated separators or
  // dot segments. A single leading or trailing slash is preserved.
  if (rawPath.length === 0 || rawPath.includes("//") || rawPath.split("/").some(encodedDotSegment))
    issues.push("Operation path must be normalized and cannot contain dot segments")
  if (URL.parse(value, "https://target.invalid")?.origin !== "https://target.invalid")
    issues.push("Operation path cannot change the target origin")
  return issues
}
function encodedDotSegment(segment: string): boolean {
  try {
    const decoded = decodeURIComponent(segment).toLowerCase()
    return decoded === "." || decoded === ".."
  } catch {
    return true
  }
}
