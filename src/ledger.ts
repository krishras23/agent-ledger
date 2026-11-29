// Orchestration: fetch agents + sessions, analyze, optionally enforce.
// Shared by the CLI and the Notion Worker.

import { analyzeAgent, describe, rulesFor, summarizeVersions, type Finding, type RulesConfig, type VersionSummary } from "./analyze.js"
import { NotionApiError, type LedgerClient } from "./notion.js"
import type { Agent, AgentInsights, Session } from "./types.js"

export type AgentReport = {
  agent: Agent
  insights: AgentInsights | null
  insightsError: string | null
  versions: VersionSummary[]
  findings: Finding[]
  messages: string[]
  enforcement: { action: "disabled" | "skipped" | "failed"; detail: string } | null
}

export type LedgerRun = {
  generatedAt: string
  lookbackDays: number
  sessions: Session[]
  agents: AgentReport[]
}

export async function runLedger(
  client: LedgerClient,
  opts: { rules?: RulesConfig; lookbackDays?: number; enforce?: boolean; now?: Date } = {}
): Promise<LedgerRun> {
  const now = opts.now ?? new Date()
  const lookbackDays = opts.lookbackDays ?? 30
  const agents = (await client.listAgents()).filter((a) => a.status !== "deleted")
  const sessions = await client.listSessions({
    updatedAfter: new Date(now.getTime() - lookbackDays * 86400_000),
  })

  const reports: AgentReport[] = []
  for (const agent of agents) {
    let insights: AgentInsights | null = null
    let insightsError: string | null = null
    try {
      insights = await client.insights(agent.id)
    } catch (e) {
      insightsError = e instanceof NotionApiError ? e.code : String(e)
    }
    const mine = sessions.filter((s) => s.agent_id === agent.id)
    const rules = rulesFor(agent, opts.rules)
    const findings = analyzeAgent(agent, mine, rules, now)
    const report: AgentReport = {
      agent,
      insights,
      insightsError,
      versions: summarizeVersions(mine),
      findings,
      messages: findings.map((f) => describe(f, agent.name)),
      enforcement: null,
    }

    const breach = findings.find((f) => f.kind === "daily_budget" && f.action === "disable")
    if (breach) report.enforcement = await enforce(client, agent, opts.enforce ?? false)
    reports.push(report)
  }
  return { generatedAt: now.toISOString(), lookbackDays, sessions, agents: reports }
}

async function enforce(
  client: LedgerClient,
  agent: Agent,
  live: boolean
): Promise<NonNullable<AgentReport["enforcement"]>> {
  if (agent.agent_type === "notion_ai") return { action: "skipped", detail: "personal agent has no status control" }
  if (agent.status === "disabled") return { action: "skipped", detail: `already disabled (${agent.pause_reason ?? "unknown"})` }
  if (!live) return { action: "skipped", detail: "dry run: pass --enforce / LEDGER_ENFORCE=true to disable" }
  try {
    await client.setAgentStatus(agent.id, "disabled")
    return { action: "disabled", detail: "PATCH status=disabled" }
  } catch (e) {
    return { action: "failed", detail: e instanceof Error ? e.message : String(e) }
  }
}
