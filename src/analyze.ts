// Pure analysis over sessions: per-agent and per-version cost summaries, and
// the findings the guard acts on. No I/O here, so it is tested offline.

import type { Agent, Session } from "./types.js"

export type Rules = {
  /** Max credits an agent may spend in a rolling 24h window. null = no cap. */
  dailyBudget: number | null
  /** A run is a spike if it costs >= spikeMultiplier x the median of prior runs. */
  spikeMultiplier: number
  /** ...and at least this many credits (ignore cheap noise). */
  minSpikeCredits: number
  /** Prior completed runs needed before spike detection kicks in. */
  minBaselineRuns: number
  /** Runs per version needed before comparing two versions. */
  minRunsPerVersion: number
  /** Flag a new version whose median credits/run is >= this x the previous one. */
  versionCostRatio: number
  /** Flag a new version whose failure rate rose by >= this (0..1). */
  versionFailureDelta: number
  /** Flag when the last N finished runs all failed. */
  failureStreak: number
  /** Disable the agent (PATCH status=disabled) on a daily budget breach. */
  disableOnBudgetBreach: boolean
}

export const DEFAULT_RULES: Rules = {
  dailyBudget: null,
  spikeMultiplier: 3,
  minSpikeCredits: 5,
  minBaselineRuns: 5,
  minRunsPerVersion: 5,
  versionCostRatio: 1.5,
  versionFailureDelta: 0.2,
  failureStreak: 3,
  disableOnBudgetBreach: false,
}

export type RulesConfig = {
  default?: Partial<Rules>
  /** Keyed by agent id or exact agent name. */
  agents?: Record<string, Partial<Rules>>
}

export function rulesFor(agent: Pick<Agent, "id" | "name">, config: RulesConfig = {}): Rules {
  return {
    ...DEFAULT_RULES,
    ...config.default,
    ...(config.agents?.[agent.name] ?? {}),
    ...(config.agents?.[agent.id] ?? {}),
  }
}

const FINISHED = new Set(["completed", "failed", "canceled", "terminated"])
const FAILED = new Set(["failed", "terminated"])

export function credits(s: Session): number {
  return typeof s.credits_used === "number" && Number.isFinite(s.credits_used) ? s.credits_used : 0
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!
}

const round2 = (n: number) => Math.round(n * 100) / 100
const byCreated = (a: Session, b: Session) => a.created_at.localeCompare(b.created_at)

export type VersionSummary = {
  version: number | null
  publishedAt: string | null
  runs: number
  failed: number
  failureRate: number
  totalCredits: number
  medianCredits: number
  p90Credits: number
  medianToolCalls: number
  toolTypes: string[]
}

export function summarizeVersions(sessions: Session[]): VersionSummary[] {
  const groups = new Map<number | null, Session[]>()
  for (const s of sessions) {
    if (!FINISHED.has(s.status)) continue
    const v = s.agent_version?.number ?? null
    groups.set(v, [...(groups.get(v) ?? []), s])
  }
  return [...groups.entries()]
    .map(([version, ss]) => {
      const done = ss.filter((s) => s.status === "completed")
      const c = done.map(credits)
      const failed = ss.filter((s) => FAILED.has(s.status)).length
      return {
        version,
        publishedAt: ss.find((s) => s.agent_version)?.agent_version?.published_at ?? null,
        runs: ss.length,
        failed,
        failureRate: round2(failed / ss.length),
        totalCredits: round2(ss.reduce((n, s) => n + credits(s), 0)),
        medianCredits: round2(median(c)),
        p90Credits: round2(quantile(c, 0.9)),
        medianToolCalls: median(done.map((s) => s.tool_call_count ?? 0)),
        toolTypes: [...new Set(ss.flatMap((s) => s.tool_types ?? []))].sort(),
      }
    })
    .sort((a, b) => (a.version ?? -1) - (b.version ?? -1))
}

export type Finding =
  | { kind: "run_spike"; agentId: string; sessionId: string; credits: number; baselineMedian: number; ratio: number }
  | {
      kind: "version_regression"
      agentId: string
      from: number
      to: number
      costRatio: number
      failureDelta: number
      fromMedian: number
      toMedian: number
    }
  | { kind: "daily_budget"; agentId: string; spent24h: number; budget: number; action: "disable" | "alert" }
  | { kind: "failure_streak"; agentId: string; count: number; lastError: string | null; lastErrorMessage: string | null }

export function analyzeAgent(
  agent: Pick<Agent, "id" | "name">,
  sessions: Session[],
  rules: Rules,
  now: Date
): Finding[] {
  const mine = sessions.filter((s) => s.agent_id === agent.id).sort(byCreated)
  const out: Finding[] = []

  // 1. Per-run spikes, each run judged against the runs before it.
  const prior: number[] = []
  for (const s of mine) {
    if (s.status !== "completed") continue
    const c = credits(s)
    if (prior.length >= rules.minBaselineRuns) {
      const base = median(prior)
      if (c >= rules.minSpikeCredits && base > 0 && c >= rules.spikeMultiplier * base) {
        out.push({ kind: "run_spike", agentId: agent.id, sessionId: s.id, credits: c, baselineMedian: round2(base), ratio: round2(c / base) })
      }
    }
    prior.push(c)
  }

  // 2. Latest published version vs the one before it.
  const versions = summarizeVersions(mine).filter(
    (v) => v.version !== null && v.runs >= rules.minRunsPerVersion
  )
  if (versions.length >= 2) {
    const [from, to] = versions.slice(-2) as [VersionSummary, VersionSummary]
    const costRatio = from.medianCredits > 0 ? round2(to.medianCredits / from.medianCredits) : 0
    const failureDelta = round2(to.failureRate - from.failureRate)
    if (costRatio >= rules.versionCostRatio || failureDelta >= rules.versionFailureDelta) {
      out.push({
        kind: "version_regression",
        agentId: agent.id,
        from: from.version!,
        to: to.version!,
        costRatio,
        failureDelta,
        fromMedian: from.medianCredits,
        toMedian: to.medianCredits,
      })
    }
  }

  // 3. Rolling 24h budget. Count in-flight runs too: their credits are spent.
  if (rules.dailyBudget !== null) {
    const since = now.getTime() - 24 * 3600 * 1000
    const spent = round2(
      mine.filter((s) => Date.parse(s.updated_at) >= since).reduce((n, s) => n + credits(s), 0)
    )
    if (spent > rules.dailyBudget) {
      out.push({
        kind: "daily_budget",
        agentId: agent.id,
        spent24h: spent,
        budget: rules.dailyBudget,
        action: rules.disableOnBudgetBreach ? "disable" : "alert",
      })
    }
  }

  // 4. Failure streak over the most recent finished runs.
  const finished = mine.filter((s) => FINISHED.has(s.status) && s.status !== "canceled")
  const tail = finished.slice(-rules.failureStreak)
  if (rules.failureStreak > 0 && tail.length === rules.failureStreak && tail.every((s) => FAILED.has(s.status))) {
    const last = tail[tail.length - 1]!
    out.push({
      kind: "failure_streak",
      agentId: agent.id,
      count: tail.length,
      lastError: last.error?.code ?? null,
      lastErrorMessage: last.error?.message ?? null,
    })
  }

  return out
}

export function describe(f: Finding, agentName: string): string {
  switch (f.kind) {
    case "run_spike":
      return `${agentName}: run ${f.sessionId} cost ${f.credits} credits, ${f.ratio}x its usual ${f.baselineMedian}`
    case "version_regression": {
      const bits = []
      if (f.costRatio > 0) bits.push(`median cost ${f.fromMedian} -> ${f.toMedian} credits/run (${f.costRatio}x)`)
      if (f.failureDelta !== 0) bits.push(`failure rate ${f.failureDelta > 0 ? "+" : ""}${Math.round(f.failureDelta * 100)} pts`)
      return `${agentName}: version ${f.to} vs ${f.from}: ${bits.join(", ")}`
    }
    case "daily_budget":
      return `${agentName}: spent ${f.spent24h} credits in 24h, budget ${f.budget}${f.action === "disable" ? " -> disabling" : ""}`
    case "failure_streak":
      return `${agentName}: last ${f.count} runs failed${f.lastError ? ` (${f.lastError}${f.lastErrorMessage ? `: ${f.lastErrorMessage}` : ""})` : ""}`
  }
}

/** One line per finding, except consecutive run spikes collapse into one. */
export function describeAll(findings: Finding[], agentName: string): string[] {
  const spikes = findings.filter((f): f is Extract<Finding, { kind: "run_spike" }> => f.kind === "run_spike")
  const out: string[] = []
  if (spikes.length === 1) out.push(describe(spikes[0]!, agentName))
  if (spikes.length > 1) {
    const c = spikes.map((s) => s.credits)
    const r = spikes.map((s) => s.ratio)
    out.push(
      `${agentName}: ${spikes.length} runs spiked to ${Math.min(...c)}-${Math.max(...c)} credits each (${Math.min(...r)}-${Math.max(...r)}x its usual ${spikes[0]!.baselineMedian}), latest ${spikes.at(-1)!.sessionId}`
    )
  }
  for (const f of findings) if (f.kind !== "run_spike") out.push(describe(f, agentName))
  return out
}
