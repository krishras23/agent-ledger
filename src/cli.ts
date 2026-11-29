#!/usr/bin/env node
// agent-ledger CLI.
//   agent-ledger report [--days 30] [--json] [--rules rules.json]
//   agent-ledger guard  [--enforce] [--rules rules.json]
// Needs NOTION_TOKEN (a personal access token sees the most sessions).

import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"

import type { RulesConfig } from "./analyze.js"
import { runLedger, type LedgerRun } from "./ledger.js"
import { createClient } from "./notion.js"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    days: { type: "string", default: "30" },
    json: { type: "boolean", default: false },
    enforce: { type: "boolean", default: false },
    rules: { type: "string" },
  },
})

const cmd = positionals[0] ?? "report"
if (cmd !== "report" && cmd !== "guard") {
  console.error(`unknown command ${cmd}; use report or guard`)
  process.exit(2)
}
const token = process.env.NOTION_TOKEN
if (!token) {
  console.error("NOTION_TOKEN is not set")
  process.exit(2)
}
const rules: RulesConfig | undefined = values.rules
  ? (JSON.parse(readFileSync(values.rules, "utf8")) as RulesConfig)
  : undefined

const run = await runLedger(createClient({ token }), {
  rules,
  lookbackDays: Number(values.days),
  enforce: cmd === "guard" && values.enforce,
})

if (values.json) {
  console.log(JSON.stringify(run, null, 2))
} else {
  printReport(run)
}
// Non-zero exit when guard finds something, so it can gate cron/CI.
if (cmd === "guard" && run.agents.some((a) => a.findings.length > 0)) process.exit(1)

function printReport(run: LedgerRun) {
  console.log(`agent-ledger  ${run.generatedAt}  last ${run.lookbackDays}d  ${run.sessions.length} sessions\n`)
  for (const r of run.agents) {
    const ins = r.insights
    const period = ins
      ? `${ins.total_credits_used} credits this period / limit ${ins.credit_limit ?? "none"} / ${ins.runs_completed} runs`
      : `insights unavailable (${r.insightsError})`
    console.log(`■ ${r.agent.name}  [${r.agent.status ?? "?"}${r.agent.pause_reason ? `: ${r.agent.pause_reason}` : ""}]  ${period}`)
    if (r.versions.length) {
      console.log("   version  runs  fail%  median  p90   tools/run  credits")
      for (const v of r.versions) {
        console.log(
          `   ${String(v.version ?? "-").padEnd(7)}  ${String(v.runs).padEnd(4)}  ${String(Math.round(v.failureRate * 100)).padEnd(5)}  ${String(v.medianCredits).padEnd(6)}  ${String(v.p90Credits).padEnd(5)} ${String(v.medianToolCalls).padEnd(10)} ${v.totalCredits}`
        )
      }
    }
    for (const m of r.messages) console.log(`   ! ${m}`)
    if (r.enforcement) console.log(`   → ${r.enforcement.action}: ${r.enforcement.detail}`)
    console.log()
  }
}
