// llama-swap-sync: keep OpenCode's model list in sync with a llama-swap proxy.
//
// Polls llama-swap's OpenAI-compatible `/v1/models` endpoint and registers any
// models it doesn't know about yet under an existing provider (default: `local`).
// Models already declared in opencode.json are never touched, so hand-tuned
// metadata (limits, capabilities) always wins. Models previously added by this
// plugin disappear automatically when removed from llama-swap's config.
//
// Configuration (plugin options in opencode.json, or environment):
//   baseURL     pin the discovery target; by default the plugin follows the
//               target provider's settings.baseURL, then $LLAMA_SWAP_URL,
//               then http://127.0.0.1:55000/v1
//   providerID  provider to sync into (default "local")
//   intervalMs  poll interval (default 60000)
//   overlays    per-model metadata (name, capabilities, variants, limit),
//               keyed by llama-swap model ID; overrides built-in OVERLAYS
//
// Auth for the discovery fetch: the provider's stored credential is tried first
// (the same key OpenCode uses for inference), then $LLAMA_SWAP_API_KEY / $API_KEY.
// If neither resolves, discovery degrades gracefully: the last known inventory
// is kept and nothing is removed.

import { appendFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Model, Plugin, Provider } from "@opencode/plugin"

const LOG_MAX_BYTES = 512 * 1024

interface DiscoveredModel {
  readonly id: string
  readonly name: string
}

interface Overlay {
  readonly name?: string
  readonly capabilities?: {
    readonly tools?: boolean
    readonly input?: readonly string[]
    readonly output?: readonly string[]
  }
  /** #variants offered when selecting the model (e.g. reasoning effort levels).
   *  Each variant's settings are merged into the request; `reasoningEffort`
   *  becomes `reasoning_effort` on the wire. Use the words your backend
   *  accepts (strata Qwen4: low/high/xhigh; none = thinking off). */
  readonly variants?: readonly {
    readonly id: string
    readonly settings?: Readonly<Record<string, unknown>>
    readonly body?: Readonly<Record<string, unknown>>
    readonly headers?: Readonly<Record<string, string>>
  }[]
  readonly limit?: {
    readonly context?: number
    readonly output?: number
  }
}

// Built-in per-model metadata for what llama-swap's /v1/models does not
// report (context window, output limit, vision, tool support...). Prefer the
// `overlays` plugin option in opencode.json — same shape, keyed by llama-swap
// model ID, no code edits; entries there override these per model. Without
// any entry, new models get OpenCode's fallback limits (200k context / 32k
// output) and the plugin logs a reminder.
const OVERLAYS: Readonly<Record<string, Overlay>> = {
  // example:
  // "my-new-model": {
  //   capabilities: { tools: true, input: ["text"], output: ["text"] },
  //   limit: { context: 131072, output: 16384 },
  // },
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// Plugin options arrive as unvalidated JSON; keep every field optional and
// skip malformed pieces so one typo cannot break discovery.
const parseCapabilities = (value: unknown): Overlay["capabilities"] => {
  if (!isRecord(value)) return undefined
  const capabilities: { tools?: boolean; input?: string[]; output?: string[] } = {}
  if (typeof value.tools === "boolean") capabilities.tools = value.tools
  if (Array.isArray(value.input))
    capabilities.input = value.input.filter((v): v is string => typeof v === "string")
  if (Array.isArray(value.output))
    capabilities.output = value.output.filter((v): v is string => typeof v === "string")
  return capabilities.tools === undefined &&
    capabilities.input === undefined &&
    capabilities.output === undefined
    ? undefined
    : capabilities
}

const parseVariants = (value: unknown): Overlay["variants"] => {
  if (!Array.isArray(value)) return undefined
  const variants: {
    id: string
    settings?: Record<string, unknown>
    body?: Record<string, unknown>
    headers?: Record<string, string>
  }[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue
    const headers = isRecord(entry.headers) ? entry.headers : undefined
    variants.push({
      id: entry.id,
      ...(isRecord(entry.settings) ? { settings: entry.settings } : {}),
      ...(isRecord(entry.body) ? { body: entry.body } : {}),
      ...(headers
        ? {
            headers: Object.fromEntries(
              Object.entries(headers).filter(
                (pair): pair is [string, string] => typeof pair[1] === "string",
              ),
            ),
          }
        : {}),
    })
  }
  return variants.length > 0 ? variants : undefined
}

const parseLimit = (value: unknown): Overlay["limit"] => {
  if (!isRecord(value)) return undefined
  const limit: { context?: number; output?: number } = {}
  if (typeof value.context === "number" && Number.isFinite(value.context))
    limit.context = value.context
  if (typeof value.output === "number" && Number.isFinite(value.output)) limit.output = value.output
  return limit.context === undefined && limit.output === undefined ? undefined : limit
}

export const parseOverlays = (value: unknown): Readonly<Record<string, Overlay>> => {
  if (!isRecord(value)) return {}
  const overlays: Record<string, Overlay> = {}
  for (const [id, raw] of Object.entries(value)) {
    if (id.length === 0 || !isRecord(raw)) continue
    const name = typeof raw.name === "string" ? raw.name : undefined
    const capabilities = parseCapabilities(raw.capabilities)
    const variants = parseVariants(raw.variants)
    const limit = parseLimit(raw.limit)
    if ([name, capabilities, variants, limit].every((part) => part === undefined)) continue
    overlays[id] = { name, capabilities, variants, limit }
  }
  return overlays
}

const DEFAULT_BASE_URL = "http://127.0.0.1:55000/v1"

const FALLBACK_PACKAGE = "@opencode/ai/providers/openai-compatible"

interface TargetOptions {
  readonly baseURL?: unknown
}

// Initial discovery target: explicit baseURL option, then $LLAMA_SWAP_URL,
// then the default. The provider's configured baseURL takes over once the
// first transform replay reveals it (unless the option pins the target).
export const resolveBaseURL = (options: TargetOptions): string => {
  if (options.baseURL !== undefined) return String(options.baseURL).replace(/\/+$/, "")
  return String(process.env.LLAMA_SWAP_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
}

// The provider's baseURL is the inference endpoint; discovery polls the same
// address, normalizing a wildcard bind address (0.0.0.0) to loopback.
export const readProviderBaseURL = (provider: Provider.Info): string | undefined => {
  const settings: unknown = provider.settings
  const url = isRecord(settings) ? settings.baseURL : undefined
  if (typeof url !== "string" || url.trim().length === 0) return undefined
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/, "$1127.0.0.1")
}

export default Plugin.define({
  id: "llama-swap-sync",
  async setup(ctx) {
    const options = ctx.options ?? {}
    const providerID = String(options.providerID ?? "local")
    const intervalMs = Number(options.intervalMs ?? 60_000)

    let discovered: readonly DiscoveredModel[] = []
    let signature = ""
    let failures = 0
    let syncedOnce = false
    // Dedupe registration notes across transform replays within this instance.
    const noted = new Set<string>()

    const log = (message: string) => {
      const line = `${new Date().toISOString()} ${message}\n`
      // stdout of the opencode service is /dev/null, so also append to a log
      // file next to the app log for observability.
      try {
        const path = join(homedir(), ".local", "share", "opencode", "log", "llama-swap-sync.log")
        try {
          if (statSync(path).size > LOG_MAX_BYTES) writeFileSync(path, "")
        } catch {
          // file does not exist yet
        }
        appendFileSync(path, line)
      } catch {
        // logging must never break the plugin
      }
      console.log(`[llama-swap-sync] ${message}`)
    }

    let baseURL = resolveBaseURL(options)

    // Built-in defaults, overridden per model id by the `overlays` option.
    const configOverlays = parseOverlays(options.overlays)
    if (options.overlays !== undefined && Object.keys(configOverlays).length === 0) {
      log(`options.overlays is set but contains no usable entries; ignoring it`)
    }
    const overlays: Readonly<Record<string, Overlay>> = { ...OVERLAYS, ...configOverlays }

    const resolveApiKey = async (): Promise<string | undefined> => {
      // 1. The credential stored for this provider (what inference itself uses).
      try {
        const connection = await ctx.integration.connection.active(providerID)
        if (connection) {
          const credential = await ctx.integration.connection.resolve(connection)
          if (credential?.type === "key" && credential.key) return credential.key
        }
      } catch {
        // fall through to environment
      }
      // 2. Explicit environment override.
      const fromEnv = process.env.LLAMA_SWAP_API_KEY ?? process.env.API_KEY
      return fromEnv && fromEnv.length > 0 ? fromEnv : undefined
    }

    const buildModel = (model: DiscoveredModel): Model.Info => {
      const info = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(model.id))
      const overlay = overlays[model.id]
      return {
        ...info,
        name: overlay?.name ?? (model.name.length > 0 ? model.name : model.id),
        capabilities: overlay?.capabilities
          ? { ...info.capabilities, ...overlay.capabilities }
          : info.capabilities,
        variants: overlay?.variants?.length
          ? overlay.variants.map((variant) => ({
              id: Model.VariantID.make(variant.id),
              ...(variant.settings ? { settings: variant.settings } : {}),
              ...(variant.body ? { body: variant.body } : {}),
              ...(variant.headers ? { headers: variant.headers } : {}),
            }))
          : info.variants,
        limit: overlay?.limit ? { ...info.limit, ...overlay.limit } : info.limit,
      }
    }

    const refresh = async (): Promise<void> => {
      try {
        const apiKey = await resolveApiKey()
        const response = await fetch(`${baseURL}/models`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) throw new Error(`GET ${baseURL}/models -> HTTP ${response.status}`)

        const body = (await response.json()) as { data?: Array<{ id?: unknown; name?: unknown }> }
        const models: DiscoveredModel[] = (body.data ?? [])
          .filter(
            (entry): entry is { id: string; name?: unknown } =>
              typeof entry.id === "string" && entry.id.length > 0,
          )
          .map((entry) => ({
            id: entry.id,
            name: typeof entry.name === "string" ? entry.name : "",
          }))
          .sort((a, b) => a.id.localeCompare(b.id))

        const nextSignature = models.map((model) => model.id).join(",")
        failures = 0
        if (!syncedOnce) {
          syncedOnce = true
          log(`discovery OK: ${models.length} model(s) from ${baseURL}/models`)
        }
        if (nextSignature === signature) return // unchanged; avoid registry churn

        const previous = new Set(discovered.map((model) => model.id))
        const next = new Set(models.map((model) => model.id))
        const added = models.filter((model) => !previous.has(model.id)).map((model) => model.id)
        const removed = discovered.filter((model) => !next.has(model.id)).map((model) => model.id)

        discovered = models
        signature = nextSignature
        if (added.length > 0 || removed.length > 0) {
          const parts: string[] = []
          if (added.length > 0) parts.push(`new: ${added.join(", ")}`)
          if (removed.length > 0) parts.push(`gone: ${removed.join(", ")}`)
          log(`llama-swap list changed (${parts.join("; ")})`)
        }
        await ctx.provider.reload()
      } catch (error) {
        failures += 1
        // Log the first failure and then every 10th (~10 min) to avoid spam.
        if (failures === 1 || failures % 10 === 0) {
          log(
            `discovery failed ${failures}x in a row, keeping last known inventory: ${String(error)}`,
          )
        }
      }
    }

    // Register the transform first; it is replayed from scratch on every
    // rebuild, so it must derive the full model list from captured state.
    await ctx.provider.transform((editor) => {
      const record = editor.get(providerID)

      if (!record) {
        // Provider not present in config: register a minimal OpenAI-compatible
        // provider so discovery still works on a fresh setup.
        if (discovered.length === 0) return
        editor.add({
          info: {
            ...Provider.Info.empty(Provider.ID.make(providerID)),
            name: providerID,
            activation: "enabled",
            package: FALLBACK_PACKAGE,
            settings: { baseURL },
          },
          models: discovered.map(buildModel),
        })
        return
      }

      // Follow the provider's configured baseURL for discovery unless the
      // option pins it; re-poll right away when it points somewhere new.
      if (options.baseURL === undefined) {
        const configured = readProviderBaseURL(record.provider)
        if (configured !== undefined && configured !== baseURL) {
          baseURL = configured
          log(`following provider "${providerID}" baseURL: ${baseURL}`)
          void refresh()
        }
      }

      // Keep every existing (config-declared) model exactly as it is, then add
      // discovered models that are not already known.
      const models = [...record.models.values()]
      const known = new Set(record.models.keys())
      const addedIds: string[] = []
      for (const model of discovered) {
        if (known.has(model.id)) continue
        models.push(buildModel(model))
        addedIds.push(model.id)
      }
      if (addedIds.length === 0) return // nothing new to contribute
      for (const id of addedIds) {
        if (noted.has(id)) continue
        noted.add(id)
        if (!overlays[id]) {
          log(
            `registered "${id}" with default limits (200k context / 32k output); ` +
              `add an "overlays" entry for it in the plugin options if it differs`,
          )
        }
      }
      editor.models.set(providerID, models)
    })

    await refresh()
    const timer = setInterval(() => void refresh(), intervalMs)
    log(
      `watching ${baseURL}/models every ${Math.round(intervalMs / 1000)}s (provider "${providerID}")`,
    )
    return () => clearInterval(timer)
  },
})
