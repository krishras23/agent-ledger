import assert from "node:assert/strict"
import { test } from "node:test"

import { analyzeAgent, DEFAULT_RULES, describe, median, rulesFor, summarizeVersions } from "../src/analyze.js"
import { runs, session } from "./fixtures.js"

const A = { id: "a1", name: "Triage bot" }
const NOW = new Date("2026-11-20T00:00:00Z")
const day = (d: number) => new Date(Date.UTC(2026, 10, d))

test("median handles even, odd, empty", () => {
  assert.equal(median([]), 0)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
})

test("rulesFor layers default < name < id", () => {
  const r = rulesFor(A, {
    default: { spikeMultiplier: 4, dailyBudget: 10 },
    agents: { "Triage bot": { dailyBudget: 20, failureStreak: 9 }, a1: { dailyBudget: 30 } },
  })
  assert.equal(r.spikeMultiplier, 4)
  assert.equal(r.failureStreak, 9)
  assert.equal(r.dailyBudget, 30)
  assert.equal(r.minBaselineRuns, DEFAULT_RULES.minBaselineRuns)
})

test("run spike is judged against prior runs only", () => {
  const ss = [...runs("a1", 5, 2, 1, day(1)), session({ agent_id: "a1", credits: 40, version: 1, at: day(2).toISOString() })]
  const f = analyzeAgent(A, ss, DEFAULT_RULES, NOW)
  const spike = f.find((x) => x.kind === "run_spike")
  assert.ok(spike && spike.kind === "run_spike")
  assert.equal(spike.credits, 40)
  assert.equal(spike.baselineMedian, 2)
  assert.equal(spike.ratio, 20)
})

test("no spike before baseline exists, and none below the credit floor", () => {
  const early = [session({ agent_id: "a1", credits: 100, at: day(1).toISOString() }), ...runs("a1", 3, 1, 1, day(2))]
  assert.equal(analyzeAgent(A, early, DEFAULT_RULES, NOW).filter((f) => f.kind === "run_spike").length, 0)
  const cheap = [...runs("a1", 6, 0.5, 1, day(1)), session({ agent_id: "a1", credits: 4, at: day(3).toISOString() })]
  assert.equal(analyzeAgent(A, cheap, DEFAULT_RULES, NOW).filter((f) => f.kind === "run_spike").length, 0)
})

test("version regression flags the latest version's cost jump", () => {
  const ss = [...runs("a1", 6, 2, 3, day(1)), ...runs("a1", 6, 5, 4, day(5))]
  const f = analyzeAgent(A, ss, { ...DEFAULT_RULES, spikeMultiplier: 100 }, NOW)
  const v = f.find((x) => x.kind === "version_regression")
  assert.ok(v && v.kind === "version_regression")
  assert.deepEqual([v.from, v.to, v.costRatio], [3, 4, 2.5])
  assert.match(describe(v, "Triage bot"), /version 4 vs 3: median cost 2 -> 5 credits\/run \(2.5x\)/)
})

test("version regression on failure rate alone", () => {
  const ss = [...runs("a1", 5, 2, 1, day(1)), ...runs("a1", 3, 2, 2, day(5)), ...runs("a1", 2, 0, 2, day(6), "failed")]
  const v = analyzeAgent(A, ss, { ...DEFAULT_RULES, failureStreak: 0 }, NOW).find((x) => x.kind === "version_regression")
  assert.ok(v && v.kind === "version_regression")
  assert.equal(v.failureDelta, 0.4)
  assert.equal(v.costRatio, 1)
})

test("versions below minRunsPerVersion are not compared", () => {
  const ss = [...runs("a1", 6, 2, 1, day(1)), ...runs("a1", 2, 50, 2, day(5))]
  const f = analyzeAgent(A, ss, { ...DEFAULT_RULES, spikeMultiplier: 1000 }, NOW)
  assert.equal(f.filter((x) => x.kind === "version_regression").length, 0)
})

test("daily budget counts in-flight runs and only the last 24h", () => {
  const old = runs("a1", 10, 10, 1, day(10)) // outside the window
  const recent = [
    session({ agent_id: "a1", credits: 30, at: "2026-11-19T10:00:00Z" }),
    session({ agent_id: "a1", credits: 25, status: "in_progress", at: "2026-11-19T12:00:00Z" }),
  ]
  const rules = { ...DEFAULT_RULES, dailyBudget: 50, disableOnBudgetBreach: true }
  const b = analyzeAgent(A, [...old, ...recent], rules, NOW).find((x) => x.kind === "daily_budget")
  assert.ok(b && b.kind === "daily_budget")
  assert.equal(b.spent24h, 55)
  assert.equal(b.action, "disable")
  assert.equal(analyzeAgent(A, recent, { ...rules, dailyBudget: 60 }, NOW).filter((x) => x.kind === "daily_budget").length, 0)
})

test("failure streak ignores canceled runs and resets on success", () => {
  const ss = [
    ...runs("a1", 2, 1, 1, day(1), "failed"),
    session({ agent_id: "a1", status: "canceled", at: day(2).toISOString() }),
    session({ agent_id: "a1", status: "failed", error: { code: "tool_error", message: "x", retryable: false }, at: day(3).toISOString() }),
  ]
  const f = analyzeAgent(A, ss, DEFAULT_RULES, NOW).find((x) => x.kind === "failure_streak")
  assert.ok(f && f.kind === "failure_streak")
  assert.equal(f.lastError, "tool_error")
  const recovered = [...ss, session({ agent_id: "a1", at: day(4).toISOString() })]
  assert.equal(analyzeAgent(A, recovered, DEFAULT_RULES, NOW).filter((x) => x.kind === "failure_streak").length, 0)
})

test("other agents' sessions are ignored; null credits count as 0", () => {
  const ss = [...runs("other", 6, 1, 1, day(1)), session({ agent_id: "other", credits: 99, at: day(2).toISOString() })]
  assert.deepEqual(analyzeAgent(A, ss, DEFAULT_RULES, NOW), [])
  const v = summarizeVersions([session({ agent_id: "a1", credits_used: null } as never)])
  assert.equal(v[0]!.totalCredits, 0)
})

test("summarizeVersions skips unfinished runs and sorts by version", () => {
  const ss = [...runs("a1", 2, 4, 2, day(2)), ...runs("a1", 2, 1, 1, day(1)), session({ agent_id: "a1", status: "in_progress", version: 1 })]
  const v = summarizeVersions(ss)
  assert.deepEqual(v.map((x) => [x.version, x.runs, x.medianCredits]), [[1, 2, 1], [2, 2, 4]])
})

test("describeAll collapses consecutive spikes into one line", async () => {
  const { describeAll } = await import("../src/analyze.js")
  const ss = [...runs("a1", 6, 2, 1, day(1)), ...runs("a1", 3, 30, 1, day(3))]
  const msgs = describeAll(analyzeAgent(A, ss, DEFAULT_RULES, NOW), "Triage bot")
  assert.equal(msgs.length, 1)
  assert.match(msgs[0]!, /^Triage bot: 3 runs spiked to 30-30 credits each/)
})
