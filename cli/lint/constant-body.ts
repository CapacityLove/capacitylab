import { requestSteps, type Rule } from "./rule.js"

const WRITES = new Set(["POST", "PUT", "PATCH"])

/** Одно и то же тело: сервер отвечает на повтор, а не на новую запись. */
export const constantBody: Rule = (folder) =>
  requestSteps(folder).flatMap(({ place, step, operation: { method, path, body, secrets } }) =>
    !WRITES.has(method) ||
    body === undefined ||
    step.replacements.length > 0 ||
    secrets.some(({ placement }) => placement.kind !== "header") ||
    (body.kind === "multipart" && body.value.some((part) => "file" in part))
      ? []
      : [
          {
            place: `${place} ${method} ${path}`,
            message:
              "every iteration sends the same body, which a server may answer from a cache or as a duplicate; take a field from an input that changes",
          },
        ],
  )
