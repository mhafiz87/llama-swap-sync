import assert from "node:assert/strict"
import { after, beforeEach, describe, it } from "node:test"
import { parseOverlays, readProviderBaseURL, resolveBaseURL } from "../index.ts"

describe("resolveBaseURL", () => {
  const savedUrl = process.env.LLAMA_SWAP_URL
  after(() => {
    if (savedUrl === undefined) delete process.env.LLAMA_SWAP_URL
    else process.env.LLAMA_SWAP_URL = savedUrl
  })
  beforeEach(() => {
    delete process.env.LLAMA_SWAP_URL
  })

  it("falls back to the default", () => {
    assert.equal(resolveBaseURL({}), "http://127.0.0.1:55000/v1")
  })

  it("uses the baseURL option", () => {
    assert.equal(resolveBaseURL({ baseURL: "http://h:1/v2" }), "http://h:1/v2")
  })

  it("trims trailing slashes", () => {
    assert.equal(resolveBaseURL({ baseURL: "http://h:1/v1///" }), "http://h:1/v1")
  })

  it("falls back to $LLAMA_SWAP_URL", () => {
    process.env.LLAMA_SWAP_URL = "http://env-host:1234/v1"
    assert.equal(resolveBaseURL({}), "http://env-host:1234/v1")
  })

  it("prefers the option over the environment", () => {
    process.env.LLAMA_SWAP_URL = "http://env-host:1234/v1"
    assert.equal(resolveBaseURL({ baseURL: "http://opt:9/v1" }), "http://opt:9/v1")
  })
})

describe("readProviderBaseURL", () => {
  type AnyProvider = Parameters<typeof readProviderBaseURL>[0]
  const read = (settings: unknown): string | undefined =>
    readProviderBaseURL({ settings } as unknown as AnyProvider)

  it("normalizes the wildcard bind address to loopback", () => {
    assert.equal(read({ baseURL: "http://0.0.0.0:55000/v1" }), "http://127.0.0.1:55000/v1")
    assert.equal(read({ baseURL: "http://0.0.0.0/v1" }), "http://127.0.0.1/v1")
  })

  it("trims surrounding whitespace and trailing slashes", () => {
    assert.equal(read({ baseURL: " http://h:1/v1/ " }), "http://h:1/v1")
  })

  it("leaves other hosts untouched", () => {
    assert.equal(read({ baseURL: "https://example.com/v1" }), "https://example.com/v1")
    assert.equal(read({ baseURL: "http://gpu-box:55000/v1" }), "http://gpu-box:55000/v1")
    assert.equal(read({ baseURL: "http://0.0.0.0.evil.com/v1" }), "http://0.0.0.0.evil.com/v1")
  })

  it("returns undefined for missing or malformed values", () => {
    assert.equal(read(undefined), undefined)
    assert.equal(read({}), undefined)
    assert.equal(read({ baseURL: "  " }), undefined)
    assert.equal(read({ baseURL: 42 }), undefined)
    assert.equal(read("nonsense"), undefined)
  })
})

describe("parseOverlays", () => {
  // Parsers may leave keys undefined; compare without them.
  const defined = (overlay: unknown): unknown =>
    Object.fromEntries(
      Object.entries(overlay as Record<string, unknown>).filter(([, v]) => v !== undefined),
    )

  it("returns {} for non-object input", () => {
    for (const value of [undefined, null, 42, "x", true, []]) {
      assert.deepEqual(parseOverlays(value), {})
    }
  })

  it("parses a complete entry", () => {
    const overlays = parseOverlays({
      "my-model": {
        name: "My Model",
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "none", body: { thinking: false }, headers: { "X-Test": "1", bad: 2 } },
        ],
        limit: { context: 131072, output: 16384 },
      },
    })
    assert.deepEqual(overlays["my-model"], {
      name: "My Model",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [
        { id: "low", settings: { reasoningEffort: "low" } },
        { id: "none", body: { thinking: false }, headers: { "X-Test": "1" } },
      ],
      limit: { context: 131072, output: 16384 },
    })
  })

  it("skips entries without usable fields", () => {
    const overlays = parseOverlays({
      empty: {},
      junk: "not-an-object",
      alsoJunk: [],
      "": { limit: { context: 1 } },
    })
    assert.deepEqual(overlays, {})
  })

  it("drops malformed capability and name fields", () => {
    const overlays = parseOverlays({
      m: { name: 42, capabilities: { tools: "yes", input: ["text", 5, null], output: "text" } },
    })
    assert.deepEqual(defined(overlays.m), { capabilities: { input: ["text"] } })
  })

  it("skips variants without a usable id", () => {
    const overlays = parseOverlays({
      m: {
        variants: [
          { settings: { a: 1 } },
          { id: "", a: 1 },
          "nope",
          { id: "low", settings: { reasoningEffort: "low" } },
        ],
      },
    })
    assert.deepEqual(defined(overlays.m), {
      variants: [{ id: "low", settings: { reasoningEffort: "low" } }],
    })
  })

  it("treats an empty variant list as absent", () => {
    assert.deepEqual(parseOverlays({ m: { variants: [] } }), {})
  })

  it("passes variant bodies through as-is", () => {
    const overlays = parseOverlays({
      m: { variants: [{ id: "v", body: { thinking: false, depth: 2 } }] },
    })
    assert.deepEqual(defined(overlays.m), {
      variants: [{ id: "v", body: { thinking: false, depth: 2 } }],
    })
  })

  it("keeps only string header values", () => {
    const overlays = parseOverlays({
      m: { variants: [{ id: "v", headers: { good: "yes", bad: 5, also: true } }] },
    })
    assert.deepEqual(defined(overlays.m), { variants: [{ id: "v", headers: { good: "yes" } }] })
  })

  it("validates limit numbers", () => {
    const overlays = parseOverlays({
      m: { limit: { context: "100", output: Number.POSITIVE_INFINITY, extra: 1 } },
    })
    assert.deepEqual(overlays, {})
  })
})
