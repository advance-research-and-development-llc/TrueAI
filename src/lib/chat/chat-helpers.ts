/**
 * Pure chat history & regeneration helpers shared by `App.tsx`.
 * Keeps conversation-scoping and context-window slicing deterministic and
 * directly unit-testable.
 */

import type { ModelMessage } from '@/lib/llm-runtime/ai-sdk'
import type { Message } from '@/lib/types'

export interface HistoryWindowOptions {
  useConversationContext?: boolean
  contextWindowSize?: number
}

/**
 * Filter messages to a single conversation and slice to the user's configured
 * context window (`contextWindowSize`) when `useConversationContext !== false`.
 */
export function buildScopedHistory(
  allMessages: readonly Message[] | undefined,
  conversationId: string,
  opts: HistoryWindowOptions = {},
): { conversationMessages: Message[]; history: ModelMessage[] } {
  const conversationMessages = (allMessages || []).filter(
    (m) => m.conversationId === conversationId,
  )
  const useContext = opts.useConversationContext !== false
  const windowSize = Math.max(1, opts.contextWindowSize ?? 20)
  const scoped = useContext ? conversationMessages.slice(-windowSize) : []
  const history: ModelMessage[] = scoped.map(
    (m) => ({ role: m.role, content: m.content }) as ModelMessage,
  )
  return { conversationMessages, history }
}

export interface RegenerateTarget {
  userPrompt: string
  history: ModelMessage[]
}

/**
 * Given the active conversation's message list and an assistant message ID,
 * locate the closest preceding user prompt and return the bounded history
 * strictly BEFORE that user prompt (so regenerating never duplicates the user
 * bubble and never leaks messages from other conversations).
 */
export function resolveRegenerateTarget(
  conversationMessages: readonly Message[],
  assistantMessageId: string,
  opts: HistoryWindowOptions = {},
): RegenerateTarget | null {
  const targetIdx = conversationMessages.findIndex((m) => m.id === assistantMessageId)
  if (targetIdx < 1) return null
  const target = conversationMessages[targetIdx]
  if (!target || target.role !== 'assistant') return null

  let userIdx = targetIdx - 1
  while (userIdx >= 0 && conversationMessages[userIdx].role !== 'user') {
    userIdx--
  }
  if (userIdx < 0) return null

  const previousMessage = conversationMessages[userIdx]
  const useContext = opts.useConversationContext !== false
  const windowSize = Math.max(1, opts.contextWindowSize ?? 20)
  const prior = conversationMessages.slice(0, userIdx)
  const scoped = useContext ? prior.slice(-windowSize) : []
  const history: ModelMessage[] = scoped.map(
    (m) => ({ role: m.role, content: m.content }) as ModelMessage,
  )
  return { userPrompt: previousMessage.content, history }
}
