# What stays stable

Scripts, pipelines and agents may rely on the parts below. Everything else may change in any release.

## Stable

| Part | Where it is described |
|---|---|
| Exit codes of `capacitylab-load` | [ci.md](/docs/ci.md#exit-codes) |
| The `code` of an error, in `--json` and in answers of the API | [api.md](/docs/api.md) |
| The envelope of `--json`, `capacitylab.cli/1`, with the `data` of each command | `capacitylab-load schema cli` |
| Fields of the summary, `capacitylab.summary/2` | https://capacitylab.dev/schemas/summary/2.json |
| Paths, methods and fields of the API | https://capacitylab.dev/api/openapi.json |
| The folder format `load-folder/1`: a folder that passes `check` keeps passing | https://capacitylab.dev/schemas/load-folder/1/arazzo.json |

New fields, new error codes and new values of an enumeration may appear at any time, so a client passes over what it does not know.

## Not stable

- Whatever a command or a guide calls experimental.
- Texts of messages, tables and progress lines: read `code` and `data`, not the words.
- The order of fields, of lines in tables and of warnings.

## How something stable goes away

It is announced in the notes of a release and in the `warnings` of the command that uses it, and keeps working for at least 90 days and one more minor version. A format that loses or changes a field gets a new number, and with it a new address: the file at an old address only grows.

## Schemas for an editor

`init` and `import` put this line on top of `scenario.arazzo.yaml`; add it to an older file yourself:

```yaml
# yaml-language-server: $schema=https://capacitylab.dev/schemas/load-folder/1/arazzo.json
```

An editor with the YAML language server (VS Code with the YAML extension, Neovim, JetBrains through a plugin) then completes the fields, shows what each one means and underlines a misspelled one. The front matter of `README.md` has a schema too, but editors do not apply a schema to YAML inside Markdown.

| Format | Address | Print it |
|---|---|---|
| Scenario | https://capacitylab.dev/schemas/load-folder/1/arazzo.json | `capacitylab-load schema arazzo` |
| Front matter of `LOAD/README.md` | https://capacitylab.dev/schemas/load-folder/1/readme.json | `capacitylab-load schema manifest` |
| Plan of `compile` | https://capacitylab.dev/schemas/load-plan/1.json | `capacitylab-load schema plan` |
| Summary | https://capacitylab.dev/schemas/summary/2.json | `capacitylab-load schema summary` |
| Lines of `run --events` | https://capacitylab.dev/schemas/run-events/1.json | `capacitylab-load schema events` |
| Output of `--json` | https://capacitylab.dev/schemas/cli/1.json | `capacitylab-load schema cli` |

`schema` prints the format of the version you have installed, without the network; the site holds that of the newest one. A schema does not know everything: whether every workflow has a weight and whether a named step exists, `capacitylab-load check` decides.

## A client of the API

https://capacitylab.dev/api/openapi.json is OpenAPI 3.1 and lists every request open to customers; a generator such as `openapi-typescript` makes a client of it. The key goes into `Authorization: Bearer`.
