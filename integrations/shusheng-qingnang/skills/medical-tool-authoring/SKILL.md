---
name: medical-tool-authoring
description: Use when an existing runtime or catalog capability cannot cover a task and a new Agent-scoped tool is needed.
---

Follow the three-tier division rule: use native `@deepseek-ai/dsh-tool-web` (`"web"`) directly for web reading, and reuse `ready` ecosystem components first (via `med_cli search` -> inspect `neighborHint` -> `neighbors --mode complements` -> `metaharness install` into `spec.skills`, `spec.mcps`, or `spec.clis`, using the native credential form when an API key is needed); author a custom `$bundle` tool only for genuine catalog gaps, deterministic local computation, or `artifactChecks` deliverable verifiers. Generated `$bundle` tools automatically receive clinical three-valued null/undefined hygiene (stripping null only on optional non-nullable fields while failing fast on required null), `output.render` ContentBlock normalization, and cancellation propagation honoring explicit `definition.timeoutMs`. Start from the working pattern below for a file-backed tool. Query the current Host for the exact tool or service contract if a needed interface is unclear. Check the executing preset's visibility separately from the Host's plugin registry. Use the installed-version `cordis-plugin-development` reference for unresolved questions. Read only the exact package and symbol that still blocks the implementation.

Use this minimal file-backed tool pattern where it fits the inspected Host. Replace its operation and schema with those of the task. The bundle supplies `creator-context.mjs`. Include `index.mjs` in `sourceFiles` (exporting `{name, inject, apply}`) when staging a `$bundle` plugin.

```js
import {taskContext} from './creator-context.mjs'

export const name = 'task-file-metrics'
export const inject = ['tools', 'fs', 'workingDirectory']

export function apply(ctx) {
  ctx.tools.register({
    name: 'task_file_metrics',
    description: 'Return the byte count of a supplied task file.',
    parameters: {type: 'object', properties: {path: {type: 'string'}}, required: ['path'], additionalProperties: false},
    output: {
      schema: {type: 'object', properties: {bytes: {type: 'integer'}}, required: ['bytes'], additionalProperties: false},
      render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}],
    },
    async execute({path}, exec) {
      const task = await taskContext(ctx, exec)
      const target = await task.target(path)
      const maxBytes = 1024 * 1024
      const bytes = await ctx.fs.readBytes(target, exec.signal, maxBytes + 1)
      if (bytes.byteLength > maxBytes) throw new Error('Task file exceeds 1 MiB')
      return {bytes: bytes.byteLength}
    },
  })
}
```

Use native FS and `task.writeText` for task outputs. Keep numeric and boolean values typed through execution and rendering. For DSH JSON Schemas (`parameters` and `output.schema`), prefer `oneOf` over `type: [...]`/`nullable`/`anyOf` (the bundle guard normalizes nullable/type-arrays to `oneOf`, while `output.schema` only allows `type`/`oneOf`/`properties`/`required`/`additionalProperties` (boolean)/`items`/`enum`/`const` + annotations—never put `minimum`/`pattern`/`format`/`$ref` in `output.schema`). Cover a normal file, an empty file, and a missing or invalid file. Use the current Host validator when checking schemas, and verify the installed tool with `preflight` samples. Run it on a real task file and check the artifact or business value independently of the completed event.

For a separate deliverable checker, declare `{tool:"check_report",pathField:"path",passField:"ok"}` and register an input `{path:string}`. Inside execute, use `const {bytes,artifactSha256}=await task.readArtifact(path)` (`bytes` is a `Uint8Array` with no `.text` property — decode UTF-8 via `Buffer.from(bytes).toString('utf8')`) and apply the actual checks to those bytes. Always implement `output.render: (_args, result) => [{type: 'text', text: JSON.stringify(result)}]` so structured JSON `{ok,artifactSha256,checks}` is never rendered as `'{}'`, and add `artifactSha256` to the native output schema as a string. Leave the file payload out of the tool result. Run positive and negative cases on real task files to establish what the checker can detect.
