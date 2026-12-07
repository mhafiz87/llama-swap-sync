import assert from "node:assert/strict"
import { after, afterEach, before, describe, it } from "node:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index.ts"

// --- test doubles -----------------------------------------------------------

interface FakeState {
  reloads: number
  added: Array<{ info: unknown; models: unknown[] }>
  modelSets: Map<string, unknown[]>
  modelSetCalls: number
}

interface FakeRecord {
  provider: { settings?: unknown }
  models: Map<string, unknown>
}

const createFakeCtx = (options: Record<string, unknown>) => {
  const transforms: Array<(editor: unknown) => void> = []
  const state: FakeState = { reloads: 0, added: [], modelSets: new Map(), modelSetCalls: 0 }
  const ctx = {
    options,
    integration: {
      connection: {
        active: async (_providerID: string): Promise<unknown> => undefined,
        resolve: async (_connection: unknown): Promise<unknown> => undefined,
      },
    },
    provider: {
      reload: async (): Promise<void> => {
        state.reloads += 1
      },
      transform: async (cb: (editor: unknown) => void): Promise<void> => {
        transforms.push(cb)
      },
    },
  }
  return { ctx, transforms, state }
}

const createEditor = (records: Record<string, FakeRecord | undefined>, state: FakeState) => ({
  get: (providerID: string) => records[providerID],
  add: (input: { info: unknown; models: unknown[] }) => {
    state.added.push(input)
  },
  models: {
    set: (providerID: string, models: unknown[]) => {
      state.modelSets.set(providerID, models)
      state.modelSetCalls += 1
    },
  },
})

interface MockServer {
  baseURL: string
  requests: Array<{ url: string; authorization: string | undefined }>
  setModels: (ids: string[]) => void
  setStatus: (code: number) => void
  close: () => Promise<void>
}

const activeServers: MockServer[] = []

const startMockServer = async (): Promise<MockServer> => {
  let modelIds: string[] = []
  let status = 200
  const requests: Array<{ url: string; authorization: string | undefined }> = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers.authorization })
    if (status !== 200) {
      res.writeHead(status)
      res.end()
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: modelIds.map((id) => ({ id, name: id })) }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const mock: MockServer = {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    setModels: (ids) => {
      modelIds = ids
    },
    setStatus: (code) => {
      status = code
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
  activeServers.push(mock)
  return mock
}

// --- fixtures ---------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ids = (models: unknown): string[] => (models as Array<{ id: string }>).map((m) => m.id)

const savedHome = process.env.HOME
let tmpHome = ""
const cleanups: Array<() => void> = []

const pluginLogPath = () =>
  join(tmpHome, ".local", "share", "opencode", "log", "llama-swap-sync.log")

const setupPlugin = async (ctx: unknown): Promise<void> => {
  const cleanup = await plugin.setup(ctx as never)
  if (typeof cleanup === "function") cleanups.push(cleanup)
}

before(() => {
  // Redirect the plugin's log file into a temp dir so tests never touch the
  // real ~/.local/share/opencode/log/llama-swap-sync.log.
  tmpHome = mkdtempSync(join(tmpdir(), "llama-swap-sync-test-"))
  process.env.HOME = tmpHome
  mkdirSync(join(tmpHome, ".local", "share", "opencode", "log"), { recursive: true })
})

after(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(tmpHome, { recursive: true, force: true })
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const server of activeServers.splice(0)) await server.close()
})

// --- tests ------------------------------------------------------------------

describe("llama-swap-sync plugin", () => {
  it("registers discovered models with overlays applied", async () => {
    const server = await startMockServer()
    server.setModels(["zeta", "alpha"])
    const { ctx, transforms, state } = createFakeCtx({
      baseURL: server.baseURL,
      overlays: {
        alpha: { limit: { context: 12345, output: 678 }, capabilities: { tools: true } },
      },
    })
    await setupPlugin(ctx)
    assert.equal(transforms.length, 1)

    const editor = createEditor({ local: { provider: { settings: {} }, models: new Map() } }, state)
    transforms[0](editor)

    const models = state.modelSets.get("local") as Array<{
      id: string
      limit: { context: number }
      capabilities: { tools: boolean }
    }>
    assert.deepEqual(ids(models), ["alpha", "zeta"]) // sorted by id
    const alpha = models.find((m) => m.id === "alpha")
    assert.equal(alpha?.limit.context, 12345)
    assert.equal(alpha?.capabilities.tools, true)
    const zeta = models.find((m) => m.id === "zeta")
    assert.notEqual(zeta?.limit.context, 12345) // no overlay -> OpenCode fallback
  })

  it("keeps config-declared models untouched and skips known ids", async () => {
    const server = await startMockServer()
    server.setModels(["declared", "fresh"])
    const { ctx, transforms, state } = createFakeCtx({ baseURL: server.baseURL })
    await setupPlugin(ctx)

    const declared = { id: "declared", marker: "hand-tuned" }
    const editor = createEditor(
      { local: { provider: { settings: {} }, models: new Map([["declared", declared]]) } },
      state,
    )
    transforms[0](editor)

    const models = state.modelSets.get("local") as unknown[]
    assert.equal(models.length, 2)
    assert.equal(models[0], declared) // same object, never touched
    assert.deepEqual(ids(models.slice(1)), ["fresh"])

    // Replaying the transform is idempotent: the same models, no duplicates.
    transforms[0](editor)
    const replayed = state.modelSets.get("local") as unknown[]
    assert.equal(replayed.length, 2)
    assert.equal(replayed[0], declared)
  })

  it("registers a fallback provider when none is configured", async () => {
    const server = await startMockServer()
    server.setModels(["alpha"])
    const { ctx, transforms, state } = createFakeCtx({ baseURL: server.baseURL })
    await setupPlugin(ctx)

    transforms[0](createEditor({}, state)) // editor.get -> undefined

    assert.equal(state.added.length, 1)
    const entry = state.added[0]
    const info = entry.info as { package: string; settings: { baseURL: string } }
    assert.equal(info.package, "@opencode/ai/providers/openai-compatible")
    assert.equal(info.settings.baseURL, server.baseURL)
    assert.deepEqual(ids(entry.models), ["alpha"])
  })

  it("degrades gracefully when discovery fails", async () => {
    const server = await startMockServer()
    server.setStatus(500)
    const { ctx, transforms, state } = createFakeCtx({ baseURL: server.baseURL, intervalMs: 50 })
    await setupPlugin(ctx)

    const editor = createEditor({ local: { provider: { settings: {} }, models: new Map() } }, state)
    transforms[0](editor)

    assert.equal(state.modelSetCalls, 0)
    assert.equal(state.reloads, 0)
    assert.deepEqual(state.added, [])
  })

  it("keeps the last known inventory when polling starts failing", async () => {
    const server = await startMockServer()
    server.setModels(["alpha"])
    const { ctx, transforms, state } = createFakeCtx({ baseURL: server.baseURL, intervalMs: 50 })
    await setupPlugin(ctx)

    server.setStatus(500)
    await sleep(180) // several failed polls
    server.setStatus(200)

    const editor = createEditor({ local: { provider: { settings: {} }, models: new Map() } }, state)
    transforms[0](editor)
    assert.deepEqual(ids(state.modelSets.get("local")), ["alpha"])
  })

  it("follows the provider's baseURL for discovery", async () => {
    const serverA = await startMockServer()
    const serverB = await startMockServer()
    serverA.setModels(["alpha"])
    serverB.setModels(["beta"])
    const savedUrl = process.env.LLAMA_SWAP_URL
    process.env.LLAMA_SWAP_URL = serverA.baseURL
    try {
      const { ctx, transforms, state } = createFakeCtx({ intervalMs: 50 })
      await setupPlugin(ctx)
      assert.ok(serverA.requests.length >= 1, "initial poll should hit $LLAMA_SWAP_URL")
      assert.equal(serverB.requests.length, 0)

      // The configured provider points at server B via a wildcard bind
      // address, which discovery must normalize to loopback.
      const providerUrl = serverB.baseURL.replace("127.0.0.1", "0.0.0.0")
      const editor = createEditor(
        { local: { provider: { settings: { baseURL: providerUrl } }, models: new Map() } },
        state,
      )
      transforms[0](editor)
      await sleep(150) // capture-triggered re-poll
      assert.ok(serverB.requests.length >= 1, "discovery should follow the provider baseURL")
      assert.ok(readFileSync(pluginLogPath(), "utf8").includes("following provider"))
    } finally {
      if (savedUrl === undefined) delete process.env.LLAMA_SWAP_URL
      else process.env.LLAMA_SWAP_URL = savedUrl
    }
  })

  it("stops polling after cleanup", async () => {
    const server = await startMockServer()
    server.setModels(["alpha"])
    const { ctx } = createFakeCtx({ baseURL: server.baseURL, intervalMs: 50 })
    const cleanup = await plugin.setup(ctx as never)

    await sleep(180)
    const count = server.requests.length
    assert.ok(count >= 2, `expected repeated polls, got ${count}`)

    if (typeof cleanup === "function") cleanup()
    await sleep(150)
    assert.equal(server.requests.length, count, "no polls expected after cleanup")
  })

  it("drops models that disappear from llama-swap", async () => {
    const server = await startMockServer()
    server.setModels(["alpha", "beta"])
    const { ctx, transforms, state } = createFakeCtx({ baseURL: server.baseURL, intervalMs: 50 })
    await setupPlugin(ctx)

    const editor = createEditor({ local: { provider: { settings: {} }, models: new Map() } }, state)
    transforms[0](editor)
    assert.deepEqual(ids(state.modelSets.get("local")), ["alpha", "beta"])

    server.setModels(["alpha"]) // beta is removed from llama-swap
    await sleep(180) // a poll notices the change
    assert.ok(state.reloads >= 1, "expected a provider reload after the list change")

    transforms[0](editor)
    assert.deepEqual(ids(state.modelSets.get("local")), ["alpha"])
  })

  it("sends the stored provider credential as a bearer token", async () => {
    const server = await startMockServer()
    server.setModels(["alpha"])
    const { ctx } = createFakeCtx({ baseURL: server.baseURL })
    ctx.integration.connection.active = async () => ({ id: "conn" })
    ctx.integration.connection.resolve = async () => ({ type: "key", key: "test-key" })
    await setupPlugin(ctx)
    assert.equal(server.requests[0]?.authorization, "Bearer test-key")
  })
})
