// Notion Worker: keeps two managed databases in your workspace
//   "Agent Runs"   one row per agent session (cost, tools, version, outcome)
//   "Agent Ledger" one row per agent (period spend, per-version cost, findings)
// and exposes an agent tool so any Notion agent can answer "why is X so expensive?".
//
//   ntn workers env set NOTION_TOKEN=<personal access token>
//   ntn workers env set LEDGER_RULES='{"default":{"dailyBudget":200,"disableOnBudgetBreach":true}}'
//   ntn workers env set LEDGER_ENFORCE=true      # otherwise breaches are dry-run
//   ntn workers deploy

import { Worker, notionIcon } from "@notionhq/workers"
import * as Builder from "@notionhq/workers/builder"
import * as Schema from "@notionhq/workers/schema"
import { j } from "@notionhq/workers/schema-builder"

import type { RulesConfig } from "./analyze.js"
import { runLedger } from "./ledger.js"
import { createClient } from "./notion.js"
import type { Session } from "./types.js"

const worker = new Worker()
export default worker

function client() {
  const token = process.env.NOTION_TOKEN?.trim()
  if (!token) throw new Error("NOTION_TOKEN is not set (ntn workers env set NOTION_TOKEN=...)")
  return createClient({ token })
}
function rules(): RulesConfig | undefined {
  const raw = process.env.LEDGER_RULES?.trim()
  return raw ? (JSON.parse(raw) as RulesConfig) : undefined
}
const enforce = () => process.env.LEDGER_ENFORCE?.trim().toLowerCase() === "true"

const STATUSES = ["queued", "in_progress", "requires_action", "completed", "failed", "canceled", "terminated"]

const runs = worker.database("agentRuns", {
  type: "managed",
  initialTitle: "Agent Runs",
  primaryKeyProperty: "Session ID",
  schema: {
    databaseIcon: notionIcon("receipt"),
    properties: {
      Run: Schema.title(),
      "Session ID": Schema.richText(),
      "Agent ID": Schema.richText(),
      Version: Schema.number(),
      Status: Schema.select(STATUSES.map((name) => ({ name }))),
      Trigger: Schema.select([]),
      Credits: Schema.number(),
      "Tool calls": Schema.number(),
      Tools: Schema.multiSelect([]),
      Messages: Schema.number(),
      Error: Schema.richText(),
      Started: Schema.date(),
      Updated: Schema.date(),
    },
  } satisfies Schema.Schema<"Session ID">,
})

export function sessionToChange(s: Session) {
  return {
    type: "upsert" as const,
    key: s.id,
    properties: {
      Run: Builder.title(s.title || s.id),
      "Session ID": Builder.richText(s.id),
      "Agent ID": Builder.richText(s.agent_id),
      ...(s.agent_version ? { Version: Builder.number(s.agent_version.number) } : {}),
      Status: Builder.select(s.status),
      ...(s.trigger_type ? { Trigger: Builder.select(s.trigger_type) } : {}),
      Credits: Builder.number(s.credits_used ?? 0),
      "Tool calls": Builder.number(s.tool_call_count ?? 0),
      Tools: Builder.multiSelect(...(s.tool_types ?? [])),
      Messages: Builder.number(s.message_count ?? 0),
      Error: Builder.richText(s.error ? `${s.error.code}: ${s.error.message}` : ""),
      Started: Builder.dateTime(s.created_at),
      Updated: Builder.dateTime(s.updated_at),
    },
  }
}

type RunsState = { since: string }

worker.sync("agentRunsSync", {
  database: runs,
  mode: "incremental",
  schedule: "15m",
  execute: async (state: RunsState | undefined) => {
    // Re-read a 1h overlap so sessions that were in flight get their final cost.
    const since = state?.since ? new Date(Date.parse(state.since) - 3600_000) : new Date(Date.now() - 30 * 86400_000)
    const sessions = await client().listSessions({ updatedAfter: since })
    const latest = sessions.reduce((m, s) => (s.updated_at > m ? s.updated_at : m), state?.since ?? since.toISOString())
    return { changes: sessions.map(sessionToChange), hasMore: false, nextState: { since: latest } }
  },
})

const ledger = worker.database("agentLedger", {
  type: "managed",
  initialTitle: "Agent Ledger",
  primaryKeyProperty: "Agent ID",
  schema: {
    databaseIcon: notionIcon("chart-line"),
    properties: {
      Agent: Schema.title(),
      "Agent ID": Schema.richText(),
      Status: Schema.select([{ name: "active" }, { name: "disabled" }]),
      "Pause reason": Schema.richText(),
      "Credits this period": Schema.number(),
      "Credit limit": Schema.richText(),
      "Runs (30d)": Schema.number(),
      "Latest version": Schema.number(),
      "Median credits/run (latest)": Schema.number(),
      "Median credits/run (previous)": Schema.number(),
      Findings: Schema.richText(),
      "Needs attention": Schema.checkbox(),
      Guard: Schema.richText(),
    },
  } satisfies Schema.Schema<"Agent ID">,
})

worker.sync("agentLedgerSync", {
  database: ledger,
  mode: "replace",
  schedule: "15m",
  execute: async () => {
    const run = await runLedger(client(), { rules: rules(), enforce: enforce() })
    const changes = run.agents.map((r) => {
      const versioned = r.versions.filter((v) => v.version !== null)
      const latest = versioned.at(-1)
      const previous = versioned.at(-2)
      return {
        type: "upsert" as const,
        key: r.agent.id,
        properties: {
          Agent: Builder.title(r.agent.name),
          "Agent ID": Builder.richText(r.agent.id),
          ...(r.agent.status && r.agent.status !== "deleted" ? { Status: Builder.select(r.agent.status) } : {}),
          "Pause reason": Builder.richText(r.agent.pause_reason ?? ""),
          "Credits this period": Builder.number(r.insights?.total_credits_used ?? 0),
          "Credit limit": Builder.richText(String(r.insights?.credit_limit ?? "none")),
          "Runs (30d)": Builder.number(r.versions.reduce((n, v) => n + v.runs, 0)),
          ...(latest ? { "Latest version": Builder.number(latest.version!), "Median credits/run (latest)": Builder.number(latest.medianCredits) } : {}),
          ...(previous ? { "Median credits/run (previous)": Builder.number(previous.medianCredits) } : {}),
          Findings: Builder.richText(r.messages.join("\n")),
          "Needs attention": Builder.checkbox(r.findings.length > 0),
          Guard: Builder.richText(r.enforcement ? `${r.enforcement.action}: ${r.enforcement.detail}` : ""),
        },
      }
    })
    return { changes, hasMore: false }
  },
})

worker.tool("agentSpendReport", {
  title: "Agent spend report",
  description:
    "Explain what Notion agents cost: credits per run, per published version, spikes, budget breaches and failure streaks over the last N days. Read-only.",
  schema: j.object({
    agentName: j.string().describe("Optional: only this agent (exact name). Empty for all agents."),
    days: j.number().describe("Lookback window in days, e.g. 7 or 30."),
  }),
  execute: async ({ agentName, days }) => {
    const run = await runLedger(client(), { rules: rules(), lookbackDays: days || 30, enforce: false })
    const picked = agentName ? run.agents.filter((a) => a.agent.name === agentName) : run.agents
    return picked.map((r) => ({
      agent: r.agent.name,
      creditsThisPeriod: r.insights?.total_credits_used ?? null,
      versions: r.versions,
      findings: r.messages,
    }))
  },
})
