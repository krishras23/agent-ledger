import assert from "node:assert/strict"
import { test } from "node:test"

import { runLedger } from "../src/ledger.js"
import { createClient, NotionApiError, retryDelayMs } from "../src/notion.js"
import { agent, runs } from "./fixtures.js"

type Call = { method: string; url: string; body: any; headers: Record<string, string> }

function fakeFetch(handler: (c: Call) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit) => {
    const c: Call = { method: init.method!, url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> }
    calls.push(c)
    const r = handler(c)
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers })
  }) as unknown as typeof fetch
  return { f, calls }
}
const noSleep = async () => {}

test("sends auth + version headers and builds an and-filter", async () => {
  const { f, calls } = fakeFetch(() => ({ body: { object: "list", results: [], has_more: false, next_cursor: null } }))
  const c = createClient({ token: "secret", fetch: f })
  await c.listSessions({ agentId: "a1", updatedAfter: new Date("2026-11-01T00:00:00Z") })
  assert.equal(calls[0]!.headers.Authorization, "Bearer secret")
  assert.equal(calls[0]!.headers["Notion-Version"], "2026-03-11")
  assert.deepEqual(calls[0]!.body.filter, {
    and: [
      { property: "agent_id", string: { equals: "a1" } },
      { property: "updated_at", timestamp: { after: "2026-11-01T00:00:00.000Z" } },
    ],
  })
})

test("follows next_cursor even through an empty page", async () => {
  const pages = [
    { object: "list", results: [{ id: "x" }], has_more: true, next_cursor: "c1" },
    { object: "list", results: [], has_more: true, next_cursor: "c2" },
    { object: "list", results: [{ id: "y" }], has_more: false, next_cursor: null },
  ]
  let i = 0
  const { f, calls } = fakeFetch(() => ({ body: pages[i++] }))
  const out = await createClient({ token: "t", fetch: f }).listAgents()
  assert.deepEqual(out.map((a) => a.id), ["x", "y"])
  assert.deepEqual(calls.map((c) => c.body.start_cursor), [undefined, "c1", "c2"])
})

test("retries 429 using retry hint, then throws typed errors", async () => {
  const slept: number[] = []
  let n = 0
  const { f } = fakeFetch(() =>
    n++ === 0
      ? { status: 429, body: { object: "error", status: 429, code: "rate_limited", message: "slow", additional_data: { retry_after: "2" } } }
      : { status: 403, body: { object: "error", status: 403, code: "status_change_not_allowed", message: "no" } }
  )
  const c = createClient({ token: "t", fetch: f, sleep: async (ms) => void slept.push(ms) })
  await assert.rejects(c.setAgentStatus("a1", "disabled"), (e: unknown) => e instanceof NotionApiError && e.code === "status_change_not_allowed")
  assert.deepEqual(slept, [2000])
})

test("retryDelayMs prefers header, caps, and backs off without a hint", () => {
  assert.equal(retryDelayMs("3", undefined, 0), 3000)
  assert.equal(retryDelayMs("9999", undefined, 0), 120_000)
  assert.equal(retryDelayMs(null, undefined, 2), 4000)
})

function workspace(opts: { patchStatus?: number } = {}) {
  const now = new Date("2026-11-20T00:00:00Z")
  const agents = [
    agent({ id: "hot", name: "Hot agent" }),
    agent({ id: "me", name: "Notion AI", agent_type: "notion_ai" }),
    agent({ id: "gone", status: "deleted" }),
  ]
  const sessions = [...runs("hot", 3, 30, 1, new Date("2026-11-19T06:00:00Z")), ...runs("me", 3, 30, 1, new Date("2026-11-19T06:00:00Z"))]
  const { f, calls } = fakeFetch((c) => {
    if (c.url.endsWith("/v1/agents/query")) return { body: { object: "list", results: agents, has_more: false, next_cursor: null } }
    if (c.url.endsWith("/v1/sessions/query")) return { body: { object: "list", results: sessions, has_more: false, next_cursor: null } }
    if (c.url.includes("/insights")) return { body: { object: "agent_insights", total_credits_used: 90, credit_limit: null, runs_completed: 3 } }
    if (c.method === "PATCH") return opts.patchStatus ? { status: opts.patchStatus, body: { object: "error", status: opts.patchStatus, code: "restricted_resource", message: "system pause" } } : { body: agents[0] }
    return { status: 404, body: { object: "error", status: 404, code: "object_not_found", message: c.url } }
  })
  const rules = { default: { dailyBudget: 50, disableOnBudgetBreach: true } }
  return { client: createClient({ token: "t", fetch: f, sleep: noSleep }), calls, now, rules }
}

test("guard dry-run never PATCHes; skips deleted agents and notion_ai", async () => {
  const w = workspace()
  const run = await runLedger(w.client, { rules: w.rules, now: w.now, enforce: false })
  assert.deepEqual(run.agents.map((a) => a.agent.id), ["hot", "me"])
  assert.equal(run.agents[0]!.enforcement?.action, "skipped")
  assert.match(run.agents[1]!.enforcement!.detail, /personal agent/)
  assert.equal(w.calls.filter((c) => c.method === "PATCH").length, 0)
})

test("guard --enforce disables exactly the breaching custom agent", async () => {
  const w = workspace()
  const run = await runLedger(w.client, { rules: w.rules, now: w.now, enforce: true })
  const patches = w.calls.filter((c) => c.method === "PATCH")
  assert.equal(patches.length, 1)
  assert.match(patches[0]!.url, /\/v1\/agents\/hot$/)
  assert.deepEqual(patches[0]!.body, { status: "disabled" })
  assert.equal(run.agents[0]!.enforcement?.action, "disabled")
})

test("a refused PATCH is reported, not thrown", async () => {
  const w = workspace({ patchStatus: 403 })
  const run = await runLedger(w.client, { rules: w.rules, now: w.now, enforce: true })
  assert.equal(run.agents[0]!.enforcement?.action, "failed")
  assert.match(run.agents[0]!.enforcement!.detail, /restricted_resource/)
})
