import { describe, expect, it } from 'vitest'
import type { Message } from '@/lib/types'
import { buildScopedHistory, resolveRegenerateTarget } from './chat-helpers'

const mk = (
  id: string,
  conversationId: string,
  role: Message['role'],
  content: string,
): Message => ({
  id,
  conversationId,
  role,
  content,
  timestamp: 1000,
})

describe('buildScopedHistory', () => {
  const all: Message[] = [
    mk('m1', 'c1', 'user', 'one'),
    mk('m2', 'c2', 'user', 'other conv'),
    mk('m3', 'c1', 'assistant', 'two'),
    mk('m4', 'c1', 'user', 'three'),
    mk('m5', 'c1', 'assistant', 'four'),
  ]

  it('scopes to the active conversation and applies contextWindowSize', () => {
    const { conversationMessages, history } = buildScopedHistory(all, 'c1', {
      useConversationContext: true,
      contextWindowSize: 2,
    })
    expect(conversationMessages.map((m) => m.id)).toEqual(['m1', 'm3', 'm4', 'm5'])
    expect(history).toEqual([
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
    ])
  })

  it('returns empty history when useConversationContext is false', () => {
    const { history } = buildScopedHistory(all, 'c1', { useConversationContext: false })
    expect(history).toEqual([])
  })
})

describe('resolveRegenerateTarget', () => {
  const conv: Message[] = [
    mk('u1', 'c1', 'user', 'first prompt'),
    mk('a1', 'c1', 'assistant', 'first reply'),
    mk('u2', 'c1', 'user', 'second prompt'),
    mk('a2', 'c1', 'assistant', 'second reply'),
  ]

  it('returns the preceding user prompt and prior history without duplicating the prompt', () => {
    const target = resolveRegenerateTarget(conv, 'a2', {
      useConversationContext: true,
      contextWindowSize: 10,
    })
    expect(target).toEqual({
      userPrompt: 'second prompt',
      history: [
        { role: 'user', content: 'first prompt' },
        { role: 'assistant', content: 'first reply' },
      ],
    })
  })

  it('honors useConversationContext=false when regenerating', () => {
    const target = resolveRegenerateTarget(conv, 'a2', { useConversationContext: false })
    expect(target).toEqual({ userPrompt: 'second prompt', history: [] })
  })

  it('returns null for missing id, user message, or assistant message with no preceding user prompt', () => {
    expect(resolveRegenerateTarget(conv, 'missing')).toBeNull()
    expect(resolveRegenerateTarget(conv, 'u2')).toBeNull()
    expect(resolveRegenerateTarget([mk('a0', 'c1', 'assistant', 'orphan')], 'a0')).toBeNull()
    expect(
      resolveRegenerateTarget(
        [mk('s0', 'c1', 'system', 'sys'), mk('a1', 'c1', 'assistant', 'reply')],
        'a1',
      ),
    ).toBeNull()
  })
})
