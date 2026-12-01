/**
 * Settings panel for opt-in MCP (Model Context Protocol) servers and
 * local-only agent traces.
 *
 * Security / local-first invariants:
 *   - No MCP servers are configured by default and zero outbound network
 *     requests are made until the user explicitly adds + tests/enables one.
 *   - Optional bearer tokens are persisted exclusively via `secureStorage`
 *     (`setMcpServerToken`) — never in `localStorage` or the non-sensitive
 *     server list.
 *   - Agent trace recording (`src/lib/agent/trace.ts`) is strictly local
 *     (IndexedDB `kvStore`) and strips sensitive keys before persistence.
 */

import { useEffect, useState } from 'react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import {
  Plugs,
  Plus,
  Trash,
  ArrowClockwise,
  CheckCircle,
  WarningCircle,
  DownloadSimple,
  FileText,
} from '@phosphor-icons/react'
import { toast } from 'sonner'
import {
  getMcpServerToken,
  listMcpServers,
  probeMcpServer,
  removeMcpServer,
  saveMcpServers,
  setMcpServerToken,
  validateMcpServerUrl,
  type McpProbeResult,
  type McpServerConfig,
} from '@/lib/agent/mcp-client'
import {
  clearTrace,
  exportTraceAsJsonl,
  isTraceEnabled,
  readTrace,
  setTraceEnabled,
  type TraceEvent,
} from '@/lib/agent/trace'

const LOCAL_BRIDGE_URL = 'http://127.0.0.1:8787/mcp'

export function MCPServersSettings() {
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [saving, setSaving] = useState(false)
  const [probingId, setProbingId] = useState<string | null>(null)
  const [probeResults, setProbeResults] = useState<Record<string, McpProbeResult>>({})

  // Local agent trace state
  const [traceOn, setTraceOn] = useState(false)
  const [traceEvents, setTraceEvents] = useState<TraceEvent[]>([])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const [loadedServers, enabled, events] = await Promise.all([
          listMcpServers(),
          isTraceEnabled(),
          readTrace(),
        ])
        if (!active) return
        setServers(loadedServers)
        setTraceOn(enabled)
        setTraceEvents(events)
      } catch {
        // Best-effort initial hydration
      }
    })()
    return () => {
      active = false
    }
  }, [])

  const handleAddServer = async () => {
    const trimmedUrl = url.trim()
    if (!trimmedUrl) {
      toast.error('Please enter an MCP server URL')
      return
    }
    try {
      validateMcpServerUrl(trimmedUrl)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Invalid MCP server URL')
      return
    }

    setSaving(true)
    try {
      const id = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const entry: McpServerConfig = {
        id,
        name: name.trim() || 'MCP Server',
        url: trimmedUrl,
        enabled: true,
        timeoutMs: 10_000,
      }
      const next = await saveMcpServers([...servers, entry])
      if (token.trim().length > 0) {
        await setMcpServerToken(id, token)
      }
      setServers(next)
      setName('')
      setUrl('')
      setToken('')
      toast.success(`Added MCP server "${entry.name}"`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save MCP server')
    } finally {
      setSaving(false)
    }
  }

  const handleApplyLocalPreset = () => {
    setName('TrueAI Local Bridge')
    setUrl(LOCAL_BRIDGE_URL)
  }

  const handleToggleServer = async (id: string, enabled: boolean) => {
    try {
      const next = await saveMcpServers(
        servers.map((s) => (s.id === id ? { ...s, enabled } : s)),
      )
      setServers(next)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update MCP server')
    }
  }

  const handleRemoveServer = async (id: string) => {
    try {
      const next = await removeMcpServer(id)
      setServers(next)
      setProbeResults((prev) => {
        const copy = { ...prev }
        delete copy[id]
        return copy
      })
      toast.success('MCP server removed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to remove MCP server')
    }
  }

  const handleProbeServer = async (server: McpServerConfig) => {
    setProbingId(server.id)
    try {
      const storedToken = (await getMcpServerToken(server.id)) ?? undefined
      const result = await probeMcpServer(server, { token: storedToken })
      setProbeResults((prev) => ({ ...prev, [server.id]: result }))
      if (result.ok) {
        toast.success(
          `Connected to "${server.name}" (${result.tools.length} tool${result.tools.length === 1 ? '' : 's'})`,
        )
      } else {
        toast.error(`Connection failed: ${result.error ?? 'unreachable'}`)
      }
    } finally {
      setProbingId(null)
    }
  }

  const handleToggleTrace = async (checked: boolean) => {
    await setTraceEnabled(checked)
    setTraceOn(checked)
    toast.success(checked ? 'Local agent tracing enabled' : 'Local agent tracing disabled')
  }

  const handleRefreshTrace = async () => {
    setTraceEvents(await readTrace())
  }

  const handleExportTrace = async () => {
    const jsonl = await exportTraceAsJsonl()
    const blob = new Blob([jsonl], { type: 'application/x-ndjson' })
    const href = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = href
    link.download = `trueai-agent-trace-${Date.now()}.jsonl`
    link.click()
    URL.revokeObjectURL(href)
    toast.success('Agent trace exported')
  }

  const handleClearTrace = async () => {
    await clearTrace()
    setTraceEvents([])
    toast.success('Agent trace cleared')
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold flex items-center gap-2">
          <Plugs weight="fill" size={20} className="text-primary" />
          MCP Servers &amp; Agent Tools
        </h3>
        <p className="text-sm text-muted-foreground mt-1">
          Connect TrueAI agents to opt-in local or LAN Model Context Protocol (MCP)
          Streamable HTTP servers. Start the built-in local bridge with{' '}
          <code className="text-xs bg-muted px-1.5 py-0.5 rounded">npm run mcp:bridge:all</code>.
        </p>
      </div>

      <Card className="p-4 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h4 className="font-medium text-sm">Add MCP Server</h4>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleApplyLocalPreset}
          >
            Use Local Bridge Preset
          </Button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="mcp-server-name">Server Name</Label>
            <Input
              id="mcp-server-name"
              placeholder="TrueAI Local Bridge"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="mcp-server-url">Streamable HTTP Endpoint URL</Label>
            <Input
              id="mcp-server-url"
              placeholder={LOCAL_BRIDGE_URL}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="mcp-server-token">Bearer Token (optional, stored securely)</Label>
          <Input
            id="mcp-server-token"
            type="password"
            placeholder="Leave empty for unauthenticated localhost servers"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
          />
        </div>

        <div className="flex justify-end">
          <Button type="button" onClick={handleAddServer} disabled={saving} className="gap-1.5">
            <Plus weight="bold" size={16} />
            Add MCP Server
          </Button>
        </div>
      </Card>

      <div className="space-y-3">
        <h4 className="font-medium text-sm">Configured Servers ({servers.length})</h4>

        {servers.length === 0 ? (
          <Card className="p-6 text-center text-sm text-muted-foreground">
            No MCP servers configured. TrueAI stays 100% offline until you add and enable one.
          </Card>
        ) : (
          servers.map((server) => {
            const probe = probeResults[server.id]
            const isProbing = probingId === server.id
            return (
              <Card key={server.id} className="p-4 space-y-3">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-sm">{server.name}</span>
                      <Badge variant={server.enabled ? 'default' : 'secondary'}>
                        {server.enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground font-mono truncate mt-0.5">
                      {server.url}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={server.enabled}
                      onCheckedChange={(checked) => void handleToggleServer(server.id, checked)}
                      aria-label={`Toggle ${server.name}`}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isProbing}
                      onClick={() => void handleProbeServer(server)}
                      className="gap-1"
                    >
                      <ArrowClockwise
                        size={14}
                        className={isProbing ? 'animate-spin' : undefined}
                      />
                      Test
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${server.name}`}
                      onClick={() => void handleRemoveServer(server.id)}
                    >
                      <Trash size={16} />
                    </Button>
                  </div>
                </div>

                {probe && (
                  <div className="rounded-md bg-muted/40 p-3 text-xs space-y-2">
                    <div className="flex items-center gap-2">
                      {probe.ok ? (
                        <CheckCircle weight="fill" size={16} className="text-green-500 shrink-0" />
                      ) : (
                        <WarningCircle weight="fill" size={16} className="text-destructive shrink-0" />
                      )}
                      <span className="font-medium">
                        {probe.ok
                          ? `Connected (${probe.latencyMs}ms)${probe.serverInfo?.name ? ` · ${probe.serverInfo.name}` : ''}`
                          : `Failed: ${probe.error ?? 'Unknown error'}`}
                      </span>
                    </div>
                    {probe.ok && probe.tools.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {probe.tools.map((t) => (
                          <Badge key={t.name} variant="outline" className="font-mono text-[11px]">
                            {t.name}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </Card>
            )
          })
        )}
      </div>

      <Separator />

      <Card className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h4 className="font-medium text-sm flex items-center gap-2">
              <FileText size={16} />
              Local Agent Trace (On-Device Only)
            </h4>
            <p className="text-xs text-muted-foreground mt-0.5">
              Record agent prompts, tool calls, and results to a bounded local JSONL ring buffer
              (never sent off-device; sensitive keys scrubbed).
            </p>
          </div>
          <Switch
            checked={traceOn}
            onCheckedChange={(checked) => void handleToggleTrace(checked)}
            aria-label="Enable local agent tracing"
          />
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
          <span className="text-xs text-muted-foreground">
            Recorded events: <strong className="text-foreground">{traceEvents.length}</strong>
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void handleRefreshTrace()}>
              Refresh
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={traceEvents.length === 0}
              onClick={() => void handleExportTrace()}
              className="gap-1"
            >
              <DownloadSimple size={14} />
              Export JSONL
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={traceEvents.length === 0}
              onClick={() => void handleClearTrace()}
            >
              Clear
            </Button>
          </div>
        </div>
      </Card>
    </div>
  )
}
