# agent-ledger

**Know what your Notion Custom Agents cost, and catch the publish that made them expensive.**

People on r/Notion keep hitting the same wall: an agent "went rogue and spent all my credits in one day", "one single prompt ate 39% of my monthly credits", "burned 1,500 credits in one task". Notion shows a monthly total and pauses agents at a hard limit. What's missing is *which run* blew up, *which instructions change* caused it, and a softer brake than the monthly cap.

agent-ledger reads the Notion Agent APIs (GA 2026-11-02) and gives you:

| | What it does |
|---|---|
| **Agent Runs** database | One row per session: credits, tool calls, tool types, agent version, trigger, outcome, error. Synced into your workspace every 15 min. |
| **Agent Ledger** database | One row per agent: period spend vs. limit, median credits/run for the latest and previous published version, findings, guard actions. |
| **Version regression** | Compares the latest published `agent_version` against the previous one: "version 4 vs 3: median cost 2 -> 5 credits/run (2.5x), failure rate +40 pts". |
| **Run spikes** | Flags a run that costs ≥ 3× the median of that agent's earlier runs. |
| **Daily budget guard** | Rolling 24h budget per agent (in-flight runs count). On breach it alerts, or with enforcement on, disables the agent via `PATCH /v1/agents/{id}`. |
| **Failure streaks** | The last N finished runs all failed, with the last error code. |
| **`agentSpendReport` tool** | Lets any Notion agent answer "why is the triage agent so expensive this week?" |

![agent-ledger demo](media/demo.gif)

*Demo against a simulated workspace ([demo/server.ts](demo/server.ts)): a published instructions change that made runs 2.5x pricier, a runaway agent the guard switches off, and a broken integration. Re-record with `vhs demo/demo.tape`.*

It runs two ways from the same code: as a **Notion Worker** (two syncs + one agent tool), or as a **CLI** for cron/CI.

## CLI

```sh
npm install && npm run build
export NOTION_TOKEN=ntn_...        # personal access token (see "Access" below)
npx agent-ledger report            # table per agent and per version
npx agent-ledger report --json
npx agent-ledger guard --rules rules.json            # dry run, exit 1 on findings
npx agent-ledger guard --rules rules.json --enforce  # actually disable breaching agents
```

`rules.json` (all fields optional; keyed by agent id or exact name):

```json
{
  "default": { "dailyBudget": 200, "disableOnBudgetBreach": true },
  "agents": { "Inbox triage": { "dailyBudget": 50, "spikeMultiplier": 4 } }
}
```

Defaults: `spikeMultiplier 3`, `minSpikeCredits 5`, `minBaselineRuns 5`, `minRunsPerVersion 5`, `versionCostRatio 1.5`, `versionFailureDelta 0.2`, `failureStreak 3`, no daily budget, no enforcement.

## Notion Worker

```sh
ntn workers env set NOTION_TOKEN=ntn_...
ntn workers env set LEDGER_RULES='{"default":{"dailyBudget":200,"disableOnBudgetBreach":true}}'
ntn workers env set LEDGER_ENFORCE=true    # leave unset for alert-only
ntn workers deploy
```

Then add the `agentSpendReport` tool to an agent under **Tools and access → Add connection**.

## Access

- Endpoints used: `POST /v1/agents/query`, `GET /v1/agents/{id}/insights`, `POST /v1/sessions/query`, `PATCH /v1/agents/{id}` (Notion-Version `2026-03-11`).
- A connection token only sees sessions that connection created, so for a full ledger use a **personal access token**. Enforcement needs the "Edit selected agents" capability.
- The API can't clear a system pause (`credit_limit`, `runaway_credit_usage`), and `notion_ai` has no status control. The guard reports both instead of failing.

## Status

- 19 offline tests (`npm test`) cover the analysis rules, pagination (including empty pages with `has_more`), 429 retry hints, and dry-run vs. enforce.
- **Not yet run against a live workspace.** Field names follow the public reference. A live run is the next step.

## Design notes

- Each run is judged only against the runs before it, so a spike can't hide by raising its own baseline.
- Version comparisons wait for `minRunsPerVersion` runs on both sides, so one bad run right after a publish doesn't raise an alarm.
- The runs sync re-reads a 1h overlap so in-flight sessions get their final `credits_used`.

MIT
