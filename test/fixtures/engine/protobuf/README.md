# Protobuf corpus

A made-up table game (`table.v1.proto`): nothing here was recorded from a real service.

- `table.v1.codec.json`: the schema as the compiler (`cli/protobuf-schema.ts`) puts it into the plan. A test of the CLI
  compares this file with the compiler.
- `frames.jsonl`: one game encoded by protobufjs, one `{t, dir, b64}` a line. `dir` is `in` (`ServerMessage`) or `out`
  (`ClientMessage`).
- `make.ts` writes both files.

The engine's test decodes each frame, encodes it and decodes it again: both values are equal, and a second encoding
gives the same bytes. The bytes of protobufjs are not compared: an encoder may order the fields its own way.
