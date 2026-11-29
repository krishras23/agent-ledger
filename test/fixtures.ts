import type { Agent, Session, SessionStatus } from "../src/types.js"

let n = 0
export function session(over: Partial<Session> & { agent_id: string; credits?: number; version?: number; at?: string; status?: SessionStatus }): Session {
  n++
  const at = over.at ?? new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString()
  const { credits, version, at: _at, ...rest } = over
  return {
    object: "session",
    id: `s${n}`,
    title: `run ${n}`,
    status: "completed",
    created_at: at,
    updated_at: at,
    created_by: { id: "u1", type: "user" },
    agent_version: version === undefined ? null : { id: `v${version}`, number: version, published_at: "2026-10-01T00:00:00Z" },
    models: { type: "auto" },
    credits_used: credits ?? 1,
    tool_call_count: 3,
    tool_types: ["notion"],
    message_count: 2,
    ...rest,
  }
}

export function agent(over: Partial<Agent> & { id: string }): Agent {
  return { object: "agent", agent_type: "custom_agent", name: over.id, status: "active", pause_reason: null, ...over }
}

/** n runs at the given cost, spaced one minute apart starting at `start`. */
export function runs(agentId: string, count: number, credits: number, version: number, start: Date, status: SessionStatus = "completed"): Session[] {
  return Array.from({ length: count }, (_, i) =>
    session({ agent_id: agentId, credits, version, status, at: new Date(start.getTime() + i * 60_000).toISOString() })
  )
}
