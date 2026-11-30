// SIMULATED Notion Agent API for the demo recording. Serves a made-up
// workspace through the same endpoints and shapes agent-ledger calls in
// production. PATCH really flips the agent's status, so the second report
// shows the guard's effect. Not real Notion data.
//
//   npx tsx demo/server.ts   (listens on :4545)

import { createServer } from "node:http"

import type { Agent, Session, SessionStatus } from "../src/types.js"

const now = Date.now()
const H = 3600_000
let seq = 0
// Deterministic jitter so every recording is identical.
const jitter = (i: number, spread: number) => ((Math.sin(i * 12.9898) * 43758.5453) % 1) * spread

function mk(agentId: string, at: number, credits: number, version: number, status: SessionStatus = "completed", extra: Partial<Session> = {}): Session {
  seq++
  const iso = new Date(at).toISOString()
  return {
    object: "session",
    id: `sess_${agentId.slice(0, 4)}_${String(seq).padStart(3, "0")}`,
    agent_id: agentId,
    title: `run ${seq}`,
    status,
    created_at: iso,
    updated_at: new Date(at + 90_000).toISOString(),
    created_by: { id: "user_1", type: "user" },
    agent_version: { id: `ver_${agentId}_${version}`, number: version, published_at: iso },
    models: { type: "auto" },
    trigger_type: "schedule",
    credits_used: Math.round(credits * 100) / 100,
    tool_call_count: Math.max(1, Math.round(credits * 2)),
    tool_types: ["notion", "web_search"],
    message_count: 2,
    ...extra,
  }
}

const agents: Agent[] = [
  { object: "agent", id: "a1b2c3d4-triage", agent_type: "custom_agent", name: "Inbox triage", status: "active", pause_reason: null },
  { object: "agent", id: "e5f6a7b8-calendar", agent_type: "custom_agent", name: "Calendar optimizer", status: "active", pause_reason: null },
  { object: "agent", id: "c9d0e1f2-digest", agent_type: "custom_agent", name: "Weekly digest", status: "active", pause_reason: null },
  { object: "agent", id: "a3b4c5d6-crm", agent_type: "custom_agent", name: "CRM enrichment", status: "active", pause_reason: null },
]
const [triage, calendar, digest, crm] = agents as [Agent, Agent, Agent, Agent]

const sessions: Session[] = []
// Inbox triage: v3 was cheap; v4 (published 3 days ago) roughly 2.5x per run.
for (let i = 0; i < 20; i++) sessions.push(mk(triage.id, now - (10 * 24 - i * 8) * H, 1.8 + jitter(i, 0.3), 3))
for (let i = 0; i < 14; i++) sessions.push(mk(triage.id, now - (3 * 24 - i * 5) * H, 4.6 + jitter(i, 0.6), 4))
// Calendar optimizer: steady for weeks, then a runaway loop in the last 24h.
for (let i = 0; i < 25; i++) sessions.push(mk(calendar.id, now - (20 * 24 - i * 18) * H, 3 + jitter(i, 0.5), 2))
for (let i = 0; i < 6; i++) sessions.push(mk(calendar.id, now - (20 - i * 3) * H, 41 + jitter(i, 9), 2))
// Weekly digest: healthy.
for (let i = 0; i < 8; i++) sessions.push(mk(digest.id, now - (28 * 24 - i * 84) * H, 6 + jitter(i, 0.8), 7))
// CRM enrichment: an upstream tool started failing.
for (let i = 0; i < 9; i++) sessions.push(mk(crm.id, now - (6 * 24 - i * 12) * H, 2.2 + jitter(i, 0.2), 1))
for (let i = 0; i < 3; i++)
  sessions.push(mk(crm.id, now - (10 - i * 3) * H, 0.4, 1, "failed", { error: { code: "tool_error", message: "HubSpot connection: 401 token expired", retryable: false } }))

const list = <T>(results: T[]) => ({ object: "list", results, has_more: false, next_cursor: null })

createServer((req, res) => {
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(json))
    }
    const url = new URL(req.url ?? "/", "http://x")
    if (req.method === "POST" && url.pathname === "/v1/agents/query") return send(200, list(agents))
    if (req.method === "POST" && url.pathname === "/v1/sessions/query") {
      const after = JSON.stringify(JSON.parse(body || "{}")).match(/"after":"([^"]+)"/)?.[1]
      return send(200, list(sessions.filter((s) => !after || s.updated_at > after)))
    }
    const m = url.pathname.match(/^\/v1\/agents\/([^/]+)(\/insights)?$/)
    const agent = m && agents.find((a) => a.id === m[1])
    if (agent && m?.[2] && req.method === "GET") {
      const mine = sessions.filter((s) => s.agent_id === agent.id)
      const total = Math.round(mine.reduce((n, s) => n + (s.credits_used ?? 0), 0) * 100) / 100
      return send(200, { object: "agent_insights", total_credits_used: total, credit_limit: 1000, runs_completed: mine.length, status: agent.status, pause_reason: agent.pause_reason })
    }
    if (agent && req.method === "PATCH") {
      const { status } = JSON.parse(body) as { status: "active" | "disabled" }
      agent.status = status
      agent.pause_reason = status === "disabled" ? "disabled_from_api" : null
      return send(200, agent)
    }
    send(404, { object: "error", status: 404, code: "object_not_found", message: url.pathname })
  })
}).listen(4545, () => console.log("simulated Notion Agent API on :4545"))
