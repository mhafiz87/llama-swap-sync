# llama-swap-sync

An OpenCode V2 plugin that keeps OpenCode's model list in sync with a
[llama-swap](https://github.com/mostlygeek/llama-swap) proxy.

OpenCode has no idea about models llama-swap starts or stops at runtime. This
plugin polls llama-swap's OpenAI-compatible `GET /v1/models` endpoint and
registers every model OpenCode doesn't know about yet under a target provider.
When a model disappears from llama-swap, it disappears from OpenCode too.

## How it works

- Polls llama-swap's `/v1/models` endpoint — by default the target provider's
  `settings.baseURL` — every `intervalMs` (default 60s), with a 10s timeout
  per request.
- Registers discovered models that OpenCode doesn't know about yet under the
  `providerID` provider (default `local`).
- Models already declared in `opencode.json` are never touched — hand-tuned
  metadata (limits, capabilities) always wins.
- Models previously added by this plugin disappear automatically when they are
  removed from llama-swap's config.
- If the target provider isn't defined in any config, the plugin registers a
  minimal OpenAI-compatible provider (`@opencode/ai/providers/openai-compatible`)
  pointing at llama-swap, so discovery works on a fresh setup.
- If a poll fails (llama-swap down, auth rejected), the last known inventory is
  kept and nothing is removed. The first failure is logged, then every 10th
  consecutive failure (~10 min at the default interval).
- Unchanged model lists don't trigger registry churn.

## Requirements

- OpenCode V2 (the plugin is built against `@opencode/plugin` 2.x)
- A running llama-swap instance with its OpenAI-compatible API enabled
- Node.js + npm (for the plugin's dependencies)

## Setup

### 1. Install the plugin

OpenCode auto-discovers plugin package directories under its global plugins
directory, so this repo is designed to live at:

```text
~/.config/opencode/plugins/llama-swap-sync/
```

Install its dependencies once:

```sh
cd ~/.config/opencode/plugins/llama-swap-sync
npm install
```

For a project-local install instead, place the directory under
`<project>/.opencode/plugins/` — that location is auto-discovered per project
too.

### 2. Configure

The plugin runs with **zero configuration** using its defaults (see the table
below) plus environment variables. To pass explicit options, reference it from
the `plugins` array in `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/you/.config/opencode/plugins/llama-swap-sync",
      "options": {
        "providerID": "local",
        "baseURL": "http://127.0.0.1:55000/v1",
        "intervalMs": 60000,
      },
    },
  ],
}
```

Relative paths in `plugins` resolve from the config file containing the entry;
absolute paths and `file://` URLs work as well.

### 3. Verify

```sh
tail -f ~/.local/share/opencode/log/llama-swap-sync.log
```

You should see lines like:

```text
2026-12-07T05:46:02.514Z discovery OK: 2 model(s) from http://127.0.0.1:55000/v1/models
2026-12-07T05:46:02.514Z watching http://127.0.0.1:55000/v1/models every 60s (provider "local")
```

Synced models then show up in the model picker as `<providerID>/<model-id>`,
e.g. `local/qwen4-35b-a3b-ud-q4_k_xl`.

Config changes apply live. After editing `index.ts`, restart the background
service to pick up the new code:

```sh
opencode service restart
```

## Configuration reference

### Plugin options (`plugins` entry in `opencode.json`)

| Option       | Type   | Default          | Description                                                                             |
| ------------ | ------ | ---------------- | --------------------------------------------------------------------------------------- |
| `baseURL`    | string | follows provider | Pin the discovery target instead of the provider's `settings.baseURL` (trailing `/` OK) |
| `providerID` | string | `local`          | Provider to sync discovered models into                                                 |
| `intervalMs` | number | `60000`          | Poll interval in milliseconds                                                           |

Discovery target resolution order: `baseURL` option (pin) → the target
provider's `settings.baseURL` in `opencode.json` → `LLAMA_SWAP_URL` →
`http://127.0.0.1:55000/v1`. In the common setup only the provider's
`baseURL` is needed; the plugin follows it automatically (a wildcard bind
address like `0.0.0.0` is normalized to `127.0.0.1` for polling).

### Environment variables

| Variable             | Purpose                                                                 |
| -------------------- | ----------------------------------------------------------------------- |
| `LLAMA_SWAP_URL`     | Fallback for the discovery URL before the provider's `baseURL` is known |
| `LLAMA_SWAP_API_KEY` | Bearer token used for the `/v1/models` discovery fetch                  |
| `API_KEY`            | Fallback bearer token                                                   |

### Authentication

Discovery resolves credentials in this order:

1. The credential stored for the target provider — the same key OpenCode uses
   for inference itself.
2. `LLAMA_SWAP_API_KEY`, then `API_KEY`.

If neither resolves, the request goes out unauthenticated. If llama-swap
rejects it, the plugin keeps the last known inventory and nothing is removed.

## Per-model metadata (`overlays` option)

llama-swap's `/v1/models` does not report context window, output limit, tool
support, and similar. Models without metadata get OpenCode's fallback limits
(200k context / 32k output), and the plugin logs a reminder when it registers
one.

Give models proper metadata through the `overlays` plugin option in
`opencode.json`, keyed by the llama-swap model ID — no code edits needed, and
config changes apply live:

```jsonc
{
  "plugins": [
    {
      "package": "/home/you/.config/opencode/plugins/llama-swap-sync",
      "options": {
        "overlays": {
          "qwen4-35b-a3b-ud-q4_k_xl": {
            "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
            "variants": [
              { "id": "low", "settings": { "reasoningEffort": "low" } },
              { "id": "high", "settings": { "reasoningEffort": "high" } },
              { "id": "xhigh", "settings": { "reasoningEffort": "xhigh" } },
              { "id": "none", "settings": { "reasoningEffort": "none" } },
            ],
            "limit": { "context": 524288, "output": 524280 },
          },
          "strata_qwen38_flash_iq3s": {
            "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
            "variants": [
              { "id": "low", "settings": { "reasoningEffort": "low" } },
              { "id": "high", "settings": { "reasoningEffort": "high" } },
              { "id": "xhigh", "settings": { "reasoningEffort": "xhigh" } },
              { "id": "none", "settings": { "reasoningEffort": "none" } },
            ],
            "limit": { "context": 262144, "output": 32768 },
          },
        },
      },
    },
  ],
}
```

Available fields per model:

- `name` — optional display name (defaults to the name llama-swap reports, or
  the model ID).
- `capabilities` — `tools` (boolean) and `input` / `output` arrays (e.g.
  `["text", "image"]`).
- `variants` — reasoning-effort selector offered in the model picker.
  `settings.reasoningEffort` is sent as `reasoning_effort` on the wire — use
  the words your backend accepts (strata Qwen4 dialect: `low` / `high` /
  `xhigh`; `none` turns thinking off; the server also maps client `medium` →
  `high` and `max` → `xhigh`). `body` and `headers` entries are merged into
  requests as-is.
- `limit` — `context` and `output` token limits.

Notes:

- Entries in `overlays` override the built-in defaults in `index.ts` per model
  ID; malformed entries are skipped, so a typo cannot break discovery.
- Overlays only apply to models the plugin adds; models declared in
  `opencode.json` keep their own configured metadata.## Logs

- Plugin log: `~/.local/share/opencode/log/llama-swap-sync.log` (truncated at
  512 KB)
- Also mirrored to the OpenCode server log: `~/.local/share/opencode/log/opencode.log`

## Development

```sh
npm install
npm test          # node --test (unit + behavior tests)
npm run typecheck # tsc --noEmit
npm run format    # prettier --check .
npm run format:fix # prettier --write .
```

The tests run on Node's built-in test runner with native TypeScript support —
no extra dependencies. `test/pure.test.ts` covers the URL and overlay parsing
logic; `test/plugin.test.ts` exercises the plugin against a fake plugin
context and local mock llama-swap servers (discovery, overlays, fallback
provider, failure handling, baseURL following, cleanup).

Git hooks are managed with [prek](https://prek.j178.dev), a fast Rust-based
pre-commit alternative:

```sh
prek install # one-time: install the git hook shims
prek run --all-files # run all hooks manually against every file
```

The hooks check trailing whitespace, EOF newlines, YAML/JSON validity and file
sizes, then run a prettier format check, a TypeScript typecheck, and the unit
tests.

## Troubleshooting

- **Models never appear:** is llama-swap running? Check
  `curl http://127.0.0.1:55000/v1/models` and the plugin log for
  `discovery failed` lines. Confirm `baseURL` points at where llama-swap
  listens.
- **HTTP 401/403 during discovery:** llama-swap has auth enabled. Set
  `LLAMA_SWAP_API_KEY` or make sure the target provider has a stored credential.
- **Edits to `index.ts` seem ignored:** plugin code is loaded by the background
  service — run `opencode service restart`.
- **Full diagnostics:** see the
  [troubleshooting guide](https://opencode.ai/docs/troubleshooting); plugin
  activity is also visible in `opencode.log`.
