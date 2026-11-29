// Shapes of the Notion Agent API objects this project reads, as documented in
// the public reference (Notion-Version 2026-03-11). Only the fields we use are
// typed; everything is optional/nullable where the docs say it can be.

export type SessionStatus =
  | "queued"
  | "in_progress"
  | "requires_action"
  | "completed"
  | "failed"
  | "canceled"
  | "terminated"

export type AgentVersionRef = {
  id: string
  number: number
  published_at: string
} | null

export type Session = {
  object: "session"
  id: string
  agent_id: string
  title: string
  status: SessionStatus
  created_at: string
  updated_at: string
  created_by: { id: string; type: "user" | "bot" }
  agent_version: AgentVersionRef
  models: { type: "auto" } | { type: "pinned"; ids: (string | null)[] }
  error?: { code: string; message: string; retryable: boolean }
  trigger_type?: string
  tool_types?: string[] | null
  tool_call_count?: number | null
  credits_used?: number | null
  runs_completed?: number | null
  message_count?: number | null
}

export type AgentStatus = "active" | "disabled" | "deleted"

export type Agent = {
  object: "agent"
  id: string
  agent_type: "notion_ai" | "custom_agent" | "autofill_custom_agent" | "external"
  name: string
  description?: string | null
  status?: AgentStatus
  pause_reason?: string | null
  credit_limit?: number | "hidden" | null
  last_run_at?: string | null
  agent_version?: AgentVersionRef
  has_unpublished_changes?: boolean
}

export type AgentInsights = {
  object: "agent_insights"
  total_credits_used: number
  credit_limit: number | "hidden" | null
  runs_completed: number
  status?: AgentStatus
  pause_reason?: string | null
}

export type ListResponse<T> = {
  object: "list"
  results: T[]
  has_more: boolean
  next_cursor: string | null
}

export type NotionErrorBody = {
  object: "error"
  status: number
  code: string
  message: string
  additional_data?: Record<string, string | string[]>
}
