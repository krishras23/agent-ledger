// Minimal client for the Notion Agent APIs. Uses fetch so it runs unchanged in
// Node and inside a Notion Worker. Retries 429/529/503 using the server's
// wait hint (Retry-After header or additional_data.retry_after).

import type {
  Agent,
  AgentInsights,
  ListResponse,
  NotionErrorBody,
  Session,
} from "./types.js"

export const NOTION_API = "https://api.notion.com"
export const NOTION_VERSION = "2026-03-11"

export class NotionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: NotionErrorBody
  ) {
    super(`${status} ${code}: ${message}`)
  }
}

export type ClientOptions = {
  token: string
  fetch?: typeof fetch
  baseUrl?: string
  maxRetries?: number
  sleep?: (ms: number) => Promise<void>
}

export type SessionFilter = Record<string, unknown>

export function createClient(opts: ClientOptions) {
  const doFetch = opts.fetch ?? fetch
  const base = opts.baseUrl ?? NOTION_API
  const maxRetries = opts.maxRetries ?? 4
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(base + path, {
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      const json = text ? (JSON.parse(text) as unknown) : undefined
      if (res.ok) return json as T

      const err = json as NotionErrorBody | undefined
      const retryable = res.status === 429 || res.status === 529 || res.status === 503
      if (retryable && attempt < maxRetries) {
        await sleep(retryDelayMs(res.headers.get("retry-after"), err, attempt))
        continue
      }
      throw new NotionApiError(
        res.status,
        err?.code ?? "unknown",
        err?.message ?? (text.slice(0, 200) || res.statusText),
        err
      )
    }
  }

  async function* paginate<T>(path: string, body: Record<string, unknown>): AsyncGenerator<T> {
    let cursor: string | null | undefined
    do {
      const page: ListResponse<T> = await request("POST", path, {
        ...body,
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      })
      yield* page.results
      // Docs: keep following next_cursor while has_more, even on empty pages.
      cursor = page.has_more ? page.next_cursor : null
    } while (cursor)
  }

  return {
    request,
    async listAgents(): Promise<Agent[]> {
      const out: Agent[] = []
      for await (const a of paginate<Agent>("/v1/agents/query", {})) out.push(a)
      return out
    },
    insights(agentId: string, window?: { start: Date; end: Date }): Promise<AgentInsights> {
      const q = window
        ? `?start_time=${Math.floor(window.start.getTime() / 1000)}&end_time=${Math.floor(window.end.getTime() / 1000)}`
        : ""
      return request("GET", `/v1/agents/${encodeURIComponent(agentId)}/insights${q}`)
    },
    async listSessions(opts: { agentId?: string; updatedAfter?: Date } = {}): Promise<Session[]> {
      const parts: SessionFilter[] = []
      if (opts.agentId) parts.push({ property: "agent_id", string: { equals: opts.agentId } })
      if (opts.updatedAfter)
        parts.push({ property: "updated_at", timestamp: { after: opts.updatedAfter.toISOString() } })
      const filter = parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { and: parts }
      const out: Session[] = []
      for await (const s of paginate<Session>("/v1/sessions/query", {
        ...(filter ? { filter } : {}),
        sorts: [{ property: "updated_at", direction: "ascending" }],
      }))
        out.push(s)
      return out
    },
    setAgentStatus(agentId: string, status: "active" | "disabled"): Promise<Agent> {
      return request("PATCH", `/v1/agents/${encodeURIComponent(agentId)}`, { status })
    },
  }
}

export type LedgerClient = ReturnType<typeof createClient>

export function retryDelayMs(
  header: string | null,
  body: NotionErrorBody | undefined,
  attempt: number
): number {
  const hint = header ?? (body?.additional_data?.retry_after as string | undefined)
  const seconds = hint !== undefined ? Number(hint) : NaN
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 120) * 1000
  return Math.min(1000 * 2 ** attempt, 30_000)
}
