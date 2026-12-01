import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { MCPServersSettings } from './MCPServersSettings'
import { __resetKvStoreForTests } from '@/lib/llm-runtime/kv-store'
import { __resetTraceCacheForTests, recordTraceEvent, setTraceEnabled } from '@/lib/agent/trace'
import * as mcpClient from '@/lib/agent/mcp-client'

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}))

describe('MCPServersSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetKvStoreForTests()
    __resetTraceCacheForTests()
  })

  it('renders empty state and fills local bridge preset', async () => {
    render(<MCPServersSettings />)
    expect(await screen.findByText(/no mcp servers configured/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /use local bridge preset/i }))
    expect(screen.getByLabelText(/server name/i)).toHaveValue('TrueAI Local Bridge')
    expect(screen.getByLabelText(/streamable http endpoint url/i)).toHaveValue(
      'http://127.0.0.1:8787/mcp',
    )
  })

  it('rejects empty or invalid URLs with error toasts', async () => {
    render(<MCPServersSettings />)
    fireEvent.click(screen.getByRole('button', { name: /add mcp server/i }))
    expect(toast.error).toHaveBeenCalledWith('Please enter an MCP server URL')

    fireEvent.change(screen.getByLabelText(/streamable http endpoint url/i), {
      target: { value: 'file:///etc/passwd' },
    })
    fireEvent.click(screen.getByRole('button', { name: /add mcp server/i }))
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/http:\/\/ or https:\/\//))
  })

  it('adds, probes, toggles, and removes an MCP server', async () => {
    const probeSpy = vi.spyOn(mcpClient, 'probeMcpServer').mockResolvedValue({
      ok: true,
      serverInfo: { name: 'trueai-mcp-http-bridge', version: '0.1.0' },
      tools: [{ name: 'mathEval', description: 'Math' }],
      latencyMs: 12,
    })

    render(<MCPServersSettings />)

    fireEvent.change(screen.getByLabelText(/server name/i), { target: { value: 'My Bridge' } })
    fireEvent.change(screen.getByLabelText(/streamable http endpoint url/i), {
      target: { value: 'http://127.0.0.1:8787/mcp' },
    })
    fireEvent.change(screen.getByLabelText(/bearer token/i), { target: { value: 'secret-123' } })
    fireEvent.click(screen.getByRole('button', { name: /add mcp server/i }))

    expect(await screen.findByText('My Bridge')).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Added MCP server "My Bridge"')

    // Probe server
    fireEvent.click(screen.getByRole('button', { name: /^test$/i }))
    await waitFor(() => expect(probeSpy).toHaveBeenCalled())
    expect(await screen.findByText('mathEval')).toBeInTheDocument()

    // Probe failure path
    probeSpy.mockResolvedValueOnce({
      ok: false,
      tools: [],
      latencyMs: 5,
      error: 'ECONNREFUSED',
    })
    fireEvent.click(screen.getByRole('button', { name: /^test$/i }))
    expect(await screen.findByText(/failed: econnrefused/i)).toBeInTheDocument()

    // Toggle disabled
    fireEvent.click(screen.getByRole('switch', { name: /toggle my bridge/i }))
    expect(await screen.findByText('Disabled')).toBeInTheDocument()

    // Remove server
    fireEvent.click(screen.getByRole('button', { name: /remove my bridge/i }))
    await waitFor(() => expect(screen.queryByText('My Bridge')).not.toBeInTheDocument())
    probeSpy.mockRestore()
  })

  it('toggles, exports, and clears local agent trace', async () => {
    await setTraceEnabled(true)
    await recordTraceEvent('run-1', 'run-start', { goal: 'test' })

    const createObjSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:trace')
    const revokeObjSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    render(<MCPServersSettings />)
    expect(await screen.findByText('1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /export jsonl/i }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Agent trace exported'))

    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
    await waitFor(() => expect(screen.getByText('0')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('switch', { name: /enable local agent tracing/i }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Local agent tracing disabled'))

    createObjSpy.mockRestore()
    revokeObjSpy.mockRestore()
    clickSpy.mockRestore()
  })
})
