import {
  Alert,
  Badge,
  Box,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  Progress,
  ScrollArea,
  Select,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiAlertCircleOutline,
  mdiBrain,
  mdiCheckCircleOutline,
  mdiChevronDown,
  mdiChevronRight,
  mdiPlay,
  mdiRobotOutline,
  mdiStop,
  mdiWrenchOutline,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  agentApi,
  AgentRunSummaryModel,
  AgentTraceEventModel,
  createAgentHubConnection,
} from '@Utils/AgentApi'
import { showErrorMsg } from '@Utils/Shared'

interface AgentRunPanelProps {
  gameId: number
  challengeId: number
  onSolved?: () => void
}

const statusColor = (status?: string) => {
  switch (status) {
    case 'Solved':
      return 'teal'
    case 'Running':
    case 'Queued':
      return 'blue'
    case 'Failed':
    case 'Timeout':
      return 'red'
    case 'Cancelled':
      return 'gray'
    default:
      return 'gray'
  }
}

const isTerminalStatus = (status?: string) =>
  status === 'Solved' || status === 'Failed' || status === 'Timeout' || status === 'Cancelled'

const mergeEventsBySeq = (existing: AgentTraceEventModel[], incoming: AgentTraceEventModel[]) => {
  const bySeq = new Map<number, AgentTraceEventModel>()
  for (const e of existing) bySeq.set(e.seq, e)
  for (const e of incoming) bySeq.set(e.seq, e)
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq)
}

const formatDuration = (ms: number): string => {
  if (ms < 0) ms = 0
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}m${s.toString().padStart(2, '0')}s`
}

const formatRelTime = (ms: number): string => {
  const sec = Math.max(0, ms) / 1000
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(1).padStart(4, '0')
  return `+${m}:${s}`
}

// Lightweight token estimator (~3.2 chars/token for mixed CJK + English + code)
const estimateTokens = (text: string): number => {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x2e80) cjk++
  }
  const ascii = text.length - cjk
  return Math.max(1, Math.round(cjk * 0.65 + ascii / 3.8))
}

const formatTokens = (n: number): string => {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return `${n}`
}

type TimelineRow =
  | {
      kind: 'thinking' | 'assistant' | 'system' | 'error' | 'status'
      key: string
      seq: number
      content: string
      timestampMs: number
      relMs: number
      durationMs: number
      estTokens: number
      tokPerSec?: number
    }
  | {
      kind: 'tool'
      key: string
      seq: number
      toolName: string
      toolArgsJson?: string | null
      resultContent?: string
      pending: boolean
      timestampMs: number
      relMs: number
      durationMs: number
      estTokens: number
    }

interface TimeBreakdown {
  totalMs: number
  thinkingMs: number
  assistantMs: number
  toolMs: number
  waitMs: number
  lastEventMs: number
}

export const AgentRunPanel: FC<AgentRunPanelProps> = ({ gameId, challengeId, onSolved }) => {
  const { t } = useTranslation()
  const [runs, setRuns] = useState<AgentRunSummaryModel[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [currentRun, setCurrentRun] = useState<AgentRunSummaryModel | null>(null)
  const [events, setEvents] = useState<AgentTraceEventModel[]>([])
  const [liveThinking, setLiveThinking] = useState<string>('')
  const [liveAssistant, setLiveAssistant] = useState<string>('')
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({})
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const viewportRef = useRef<HTMLDivElement>(null)
  const hubRef = useRef<ReturnType<typeof createAgentHubConnection> | null>(null)
  const hubReadyRef = useRef<Promise<void> | null>(null)
  const selectedRunIdRef = useRef<string | null>(null)
  const currentStatusRef = useRef<string | undefined>(undefined)
  const onSolvedRef = useRef(onSolved)
  const notifiedSolvedIdsRef = useRef<Set<string>>(new Set())
  selectedRunIdRef.current = selectedRunId
  currentStatusRef.current = currentRun?.status
  onSolvedRef.current = onSolved

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight
      }
    })
  }

  const applyRunSummary = (summary: AgentRunSummaryModel, notifyIfSolved: boolean) => {
    setCurrentRun((prev) => {
      if (prev && prev.id === summary.id && isTerminalStatus(prev.status) && !isTerminalStatus(summary.status)) {
        return prev
      }
      return summary
    })
    setRuns((prev) => {
      const exists = prev.some((r) => r.id === summary.id)
      if (!exists) return [summary, ...prev]
      return prev.map((r) => {
        if (r.id !== summary.id) return r
        if (isTerminalStatus(r.status) && !isTerminalStatus(summary.status)) return r
        return summary
      })
    })
    if (isTerminalStatus(summary.status)) {
      setLiveThinking('')
      setLiveAssistant('')
    }
    if (notifyIfSolved && summary.status === 'Solved' && !notifiedSolvedIdsRef.current.has(summary.id)) {
      notifiedSolvedIdsRef.current.add(summary.id)
      showNotification({
        color: 'teal',
        title: 'Agent 解题成功！',
        message: `Agent 在第 ${summary.turns} 轮成功提交 Flag。`,
        icon: <Icon path={mdiCheckCircleOutline} size={1} />,
      })
      onSolvedRef.current?.()
    }
  }

  useEffect(() => {
    const conn = createAgentHubConnection()
    hubRef.current = conn

    conn.on('ReceiveTraceEvent', (evt: AgentTraceEventModel) => {
      if (evt.agentRunId !== selectedRunIdRef.current) return
      const isStreamDelta =
        evt.eventType === 'thinking_chunk' ||
        evt.eventType === 'assistant_chunk' ||
        evt.eventType === 'thinking_delta' ||
        evt.eventType === 'assistant_delta'

      if (isStreamDelta && isTerminalStatus(currentStatusRef.current)) return

      if (evt.eventType === 'thinking_chunk') {
        setLiveThinking((prev) => prev + evt.content)
      } else if (evt.eventType === 'assistant_chunk') {
        setLiveAssistant((prev) => prev + evt.content)
      } else if (evt.eventType === 'thinking_delta') {
        setLiveThinking(evt.content)
      } else if (evt.eventType === 'assistant_delta') {
        setLiveAssistant(evt.content)
      } else {
        if (evt.eventType === 'thinking') setLiveThinking('')
        if (evt.eventType === 'assistant') setLiveAssistant('')
        setEvents((prev) => mergeEventsBySeq(prev, [evt]))
      }
      scrollToBottom()
    })

    conn.on('ReceiveRunStatus', (summary: AgentRunSummaryModel) => {
      if (summary.id !== selectedRunIdRef.current) return
      applyRunSummary(summary, true)
    })

    conn.onreconnected(async () => {
      const rid = selectedRunIdRef.current
      if (!rid) return
      try {
        await conn.invoke('JoinRun', rid)
        const detail = await agentApi.getRunDetail(gameId, rid)
        if (selectedRunIdRef.current !== rid) return
        applyRunSummary(detail, true)
        setEvents((prev) => mergeEventsBySeq(prev, detail.events))
      } catch (e) {
        console.warn('AgentHub reconnected sync failed:', e)
      }
    })

    hubReadyRef.current = conn.start().catch((e) => {
      console.warn('AgentHub connect failed:', e)
    })

    return () => {
      hubRef.current = null
      hubReadyRef.current = null
      conn.stop().catch(() => {})
    }
  }, [gameId])

  const refreshRuns = async (autoSelectLatest = false) => {
    try {
      const list = await agentApi.listChallengeRuns(gameId, challengeId)
      setRuns(list)
      if (autoSelectLatest && list.length > 0 && !selectedRunIdRef.current) {
        for (const r of list) {
          if (r.status === 'Solved') notifiedSolvedIdsRef.current.add(r.id)
        }
        setSelectedRunId(list[0].id)
      }
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  useEffect(() => {
    setSelectedRunId(null)
    setCurrentRun(null)
    setEvents([])
    setLiveThinking('')
    setLiveAssistant('')
    setExpandedKeys({})
    refreshRuns(true)
  }, [gameId, challengeId])

  useEffect(() => {
    if (!selectedRunId) return

    let active = true
    const runId = selectedRunId
    setExpandedKeys({})

    const joinAndLoad = async () => {
      try {
        await hubReadyRef.current
        if (active && hubRef.current && hubRef.current.state === 'Connected') {
          await hubRef.current.invoke('JoinRun', runId)
        }

        const detail = await agentApi.getRunDetail(gameId, runId)
        if (!active) return
        const wasAlreadySolved = notifiedSolvedIdsRef.current.has(detail.id)
        applyRunSummary(detail, !wasAlreadySolved && currentStatusRef.current === 'Running')
        setEvents((prev) => mergeEventsBySeq(prev, detail.events))
        scrollToBottom()
      } catch (e) {
        console.warn('AgentHub join/load failed:', e)
      }
    }

    joinAndLoad()

    return () => {
      active = false
      if (hubRef.current?.state === 'Connected') {
        hubRef.current.invoke('LeaveRun', runId).catch(() => {})
      }
    }
  }, [gameId, selectedRunId])

  const isActive = currentRun?.status === 'Queued' || currentRun?.status === 'Running'

  // Tick every 500ms while active so live elapsed timers & progress bar animate smoothly
  useEffect(() => {
    if (!isActive) return
    setNowMs(Date.now())
    const tick = window.setInterval(() => setNowMs(Date.now()), 500)
    return () => window.clearInterval(tick)
  }, [isActive])

  // Reconciliation poll while active: guarantees UI never stalls even if CDN/WebSocket drops a packet
  useEffect(() => {
    if (!selectedRunId || !isActive) return

    let cancelled = false
    const runId = selectedRunId

    const timer = window.setInterval(async () => {
      try {
        const detail = await agentApi.getRunDetail(gameId, runId)
        if (cancelled || selectedRunIdRef.current !== runId) return
        applyRunSummary(detail, true)
        setEvents((prev) => {
          const merged = mergeEventsBySeq(prev, detail.events)
          return merged.length !== prev.length ? merged : prev
        })
      } catch {
        // Ignore transient poll errors
      }
    }, 2500)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [gameId, selectedRunId, isActive])

  const handleStart = async () => {
    setStarting(true)
    try {
      const run = await agentApi.startChallengeRun(gameId, challengeId)
      setRuns((prev) => [run, ...prev])
      setSelectedRunId(run.id)
      setCurrentRun(run)
      setEvents([])
      setLiveThinking('')
      setLiveAssistant('')
      setExpandedKeys({})
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setStarting(false)
    }
  }

  const handleCancel = async () => {
    if (!selectedRunId) return
    const runId = selectedRunId
    setCancelling(true)
    try {
      await agentApi.cancelRun(gameId, runId)
      setLiveThinking('')
      setLiveAssistant('')
      setCurrentRun((prev) => (prev && prev.id === runId ? { ...prev, status: 'Cancelled' } : prev))
      setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, status: 'Cancelled' } : r)))
      const detail = await agentApi.getRunDetail(gameId, runId).catch(() => null)
      if (detail && selectedRunIdRef.current === runId) {
        applyRunSummary(detail, false)
        setEvents((prev) => mergeEventsBySeq(prev, detail.events))
      }
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setCancelling(false)
    }
  }

  // Build compact paired timeline rows & time breakdown
  const { rows, breakdown, pendingToolName } = useMemo(() => {
    const startMs = currentRun?.startedAtUtc
      ? new Date(currentRun.startedAtUtc).getTime()
      : currentRun?.createdAtUtc
        ? new Date(currentRun.createdAtUtc).getTime()
        : events[0]
          ? new Date(events[0].timestampUtc).getTime()
          : nowMs

    const endMs = currentRun?.finishedAtUtc
      ? new Date(currentRun.finishedAtUtc).getTime()
      : isActive
        ? Math.max(nowMs, startMs)
        : events.length > 0
          ? new Date(events[events.length - 1].timestampUtc).getTime()
          : startMs

    const builtRows: TimelineRow[] = []
    const toolRowIndexByCallId = new Map<string, number>()

    let prevMs = startMs
    let thinkingMs = 0
    let assistantMs = 0
    let toolMs = 0
    let waitMs = 0

    for (const evt of events) {
      const ts = new Date(evt.timestampUtc).getTime()
      const delta = Math.max(0, ts - prevMs)
      const relMs = Math.max(0, ts - startMs)

      if (evt.eventType === 'tool_call') {
        waitMs += delta
        const row: TimelineRow = {
          kind: 'tool',
          key: `tool-${evt.seq}`,
          seq: evt.seq,
          toolName: evt.toolName || 'tool',
          toolArgsJson: evt.toolArgsJson,
          pending: true,
          timestampMs: ts,
          relMs,
          durationMs: 0,
          estTokens: estimateTokens(evt.toolArgsJson || ''),
        }
        const idx = builtRows.push(row) - 1
        if (evt.toolCallId) {
          toolRowIndexByCallId.set(evt.toolCallId, idx)
        }
      } else if (evt.eventType === 'tool_result') {
        toolMs += delta
        let matchedIdx: number | undefined
        if (evt.toolCallId && toolRowIndexByCallId.has(evt.toolCallId)) {
          matchedIdx = toolRowIndexByCallId.get(evt.toolCallId)
        } else {
          // Fallback: match latest pending tool with same name
          for (let i = builtRows.length - 1; i >= 0; i--) {
            const candidate = builtRows[i]
            if (candidate.kind === 'tool' && candidate.pending && candidate.toolName === (evt.toolName || 'tool')) {
              matchedIdx = i
              break
            }
          }
        }

        if (matchedIdx !== undefined) {
          const existing = builtRows[matchedIdx]
          if (existing.kind === 'tool') {
            existing.resultContent = evt.content
            existing.pending = false
            existing.durationMs = Math.max(0, ts - existing.timestampMs)
            existing.estTokens += estimateTokens(evt.content)
          }
        } else {
          builtRows.push({
            kind: 'tool',
            key: `tool-res-${evt.seq}`,
            seq: evt.seq,
            toolName: evt.toolName || 'tool',
            resultContent: evt.content,
            pending: false,
            timestampMs: ts,
            relMs,
            durationMs: delta,
            estTokens: estimateTokens(evt.content),
          })
        }
      } else if (evt.eventType === 'thinking') {
        thinkingMs += delta
        const estTok = estimateTokens(evt.content)
        const tokPerSec = delta >= 300 ? estTok / (delta / 1000) : undefined
        builtRows.push({
          kind: 'thinking',
          key: `think-${evt.seq}`,
          seq: evt.seq,
          content: evt.content,
          timestampMs: ts,
          relMs,
          durationMs: delta,
          estTokens: estTok,
          tokPerSec,
        })
      } else if (evt.eventType === 'assistant') {
        assistantMs += delta
        const estTok = estimateTokens(evt.content)
        const tokPerSec = delta >= 300 ? estTok / (delta / 1000) : undefined
        builtRows.push({
          kind: 'assistant',
          key: `asst-${evt.seq}`,
          seq: evt.seq,
          content: evt.content,
          timestampMs: ts,
          relMs,
          durationMs: delta,
          estTokens: estTok,
          tokPerSec,
        })
      } else {
        waitMs += delta
        const kind = evt.eventType === 'error' ? 'error' : evt.eventType === 'status' ? 'status' : 'system'
        builtRows.push({
          kind,
          key: `${kind}-${evt.seq}`,
          seq: evt.seq,
          content: evt.content,
          timestampMs: ts,
          relMs,
          durationMs: delta,
          estTokens: 0,
        })
      }

      prevMs = ts
    }

    // Account for currently-in-flight time slice while running
    const tailMs = Math.max(0, endMs - prevMs)
    let activePendingTool: string | null = null
    for (let i = builtRows.length - 1; i >= 0; i--) {
      const r = builtRows[i]
      if (r.kind === 'tool' && r.pending) {
        activePendingTool = r.toolName
        break
      }
    }

    if (isActive && tailMs > 0) {
      if (liveThinking) {
        thinkingMs += tailMs
      } else if (liveAssistant) {
        assistantMs += tailMs
      } else if (activePendingTool) {
        toolMs += tailMs
      } else {
        waitMs += tailMs
      }
    } else if (tailMs > 0) {
      waitMs += tailMs
    }

    const totalMs = Math.max(1, thinkingMs + assistantMs + toolMs + waitMs)

    return {
      rows: builtRows,
      pendingToolName: activePendingTool,
      breakdown: {
        totalMs,
        thinkingMs,
        assistantMs,
        toolMs,
        waitMs,
        lastEventMs: prevMs,
      } as TimeBreakdown,
    }
  }, [currentRun, events, isActive, liveThinking, liveAssistant, nowMs])

  const llmMs = breakdown.thinkingMs + breakdown.assistantMs
  const overallSpeed = useMemo(() => {
    if (!currentRun || currentRun.completionTokens <= 0) return null
    const denomSec = Math.max(0.5, (llmMs > 500 ? llmMs : breakdown.totalMs) / 1000)
    return currentRun.completionTokens / denomSec
  }, [currentRun, llmMs, breakdown.totalMs])

  const liveWaitMs = Math.max(0, nowMs - breakdown.lastEventMs)
  const pct = (ms: number) => Math.max(0, Math.round((ms / breakdown.totalMs) * 1000) / 10)

  const segments = [
    { key: 'thinking', label: '模型思考', color: 'violet', ms: breakdown.thinkingMs },
    { key: 'assistant', label: '模型输出', color: 'blue', ms: breakdown.assistantMs },
    { key: 'tool', label: '工具执行', color: 'teal', ms: breakdown.toolMs },
    { key: 'wait', label: '等待/调度', color: 'orange', ms: breakdown.waitMs },
  ]

  return (
    <Stack gap="xs">
      {/* Control Bar */}
      <Group justify="space-between" wrap="wrap" gap="xs">
        <Group gap="xs">
          <Button
            size="xs"
            leftSection={<Icon path={mdiPlay} size={0.8} />}
            loading={starting}
            disabled={isActive}
            onClick={handleStart}
          >
            运行 Agent
          </Button>
          {isActive && (
            <Button
              size="xs"
              color="red"
              variant="light"
              leftSection={<Icon path={mdiStop} size={0.8} />}
              loading={cancelling}
              onClick={handleCancel}
            >
              停止运行
            </Button>
          )}
        </Group>

        {runs.length > 0 && (
          <Select
            size="xs"
            w={240}
            placeholder="选择历史运行轨迹"
            value={selectedRunId}
            onChange={setSelectedRunId}
            data={runs.map((r, idx) => ({
              value: r.id,
              label: `#${runs.length - idx} · ${r.status} · ${r.turns} turns`,
            }))}
          />
        )}
      </Group>

      {/* Compact Telemetry Header + Multi-Segment Time Breakdown Bar */}
      {currentRun && (
        <Paper withBorder p="xs" radius="md">
          <Group justify="space-between" gap="xs" wrap="wrap" mb={6}>
            <Group gap={6}>
              <Badge size="sm" color={statusColor(currentRun.status)} variant="light">
                {currentRun.status}
              </Badge>
              {isActive && <Loader size={12} />}
              <Text size="xs" c="dimmed" ff="monospace">
                {currentRun.model}
              </Text>
              <Text size="xs" c="dimmed">
                ·
              </Text>
              <Text size="xs" fw={600} ff="monospace">
                {formatDuration(breakdown.totalMs)}
              </Text>
            </Group>

            <Group gap="sm" wrap="wrap">
              <Text size="xs" c="dimmed" ff="monospace">
                Turns: <b>{currentRun.turns}</b>
              </Text>
              <Tooltip label={`Prompt: ${currentRun.promptTokens.toLocaleString()} / Completion: ${currentRun.completionTokens.toLocaleString()}`}>
                <Text size="xs" c="dimmed" ff="monospace">
                  Tokens: <b>{formatTokens(currentRun.promptTokens)}</b>↑ / <b>{formatTokens(currentRun.completionTokens)}</b>↓
                </Text>
              </Tooltip>
              {overallSpeed !== null && (
                <Badge size="xs" variant="outline" color="violet" ff="monospace">
                  {overallSpeed.toFixed(1)} tok/s
                </Badge>
              )}
            </Group>
          </Group>

          {/* Multi-segment colored time breakdown bar */}
          <Progress.Root size={10} radius="sm">
            {segments.map((seg) => {
              const value = pct(seg.ms)
              if (value <= 0) return null
              return (
                <Tooltip
                  key={seg.key}
                  label={`${seg.label}: ${formatDuration(seg.ms)} (${value.toFixed(1)}%)`}
                >
                  <Progress.Section
                    value={value}
                    color={seg.color}
                    animated={isActive && (
                      (seg.key === 'thinking' && Boolean(liveThinking)) ||
                      (seg.key === 'assistant' && Boolean(liveAssistant)) ||
                      (seg.key === 'tool' && Boolean(pendingToolName)) ||
                      (seg.key === 'wait' && !liveThinking && !liveAssistant && !pendingToolName)
                    )}
                  />
                </Tooltip>
              )
            })}
          </Progress.Root>

          {/* Compact Legend */}
          <Group gap="md" mt={6} wrap="wrap">
            {segments.map((seg) => (
              <Group key={seg.key} gap={4} wrap="nowrap">
                <Box
                  w={8}
                  h={8}
                  style={{
                    borderRadius: 2,
                    backgroundColor: `var(--mantine-color-${seg.color}-filled)`,
                  }}
                />
                <Text size="11px" c="dimmed" ff="monospace">
                  {seg.label} {formatDuration(seg.ms)} ({pct(seg.ms).toFixed(0)}%)
                </Text>
              </Group>
            ))}
          </Group>

          {currentRun.errorMessage && (
            <Alert mt="xs" color="red" icon={<Icon path={mdiAlertCircleOutline} size={0.85} />} py={4}>
              <Text size="xs">{currentRun.errorMessage}</Text>
            </Alert>
          )}
        </Paper>
      )}

      {/* Compact Trace Stream */}
      <Paper withBorder radius="md" p="xs">
        <ScrollArea h={400} viewportRef={viewportRef} offsetScrollbars>
          {rows.length === 0 && !isActive && !liveThinking && !liveAssistant ? (
            <Stack align="center" justify="center" h={360} gap="xs">
              <Icon path={mdiRobotOutline} size={1.8} style={{ opacity: 0.35 }} />
              <Text size="sm" c="dimmed">
                点击「运行 Agent」启动自主解题，这里将实时展示时间分布、Token 速率与执行轨迹。
              </Text>
            </Stack>
          ) : (
            <Stack gap={6} pr="xs">
              {rows.map((row) => {
                if (row.kind === 'thinking') {
                  const open = Boolean(expandedKeys[row.key])
                  const preview = row.content.replace(/\s+/g, ' ').slice(0, 88)
                  return (
                    <Box
                      key={row.key}
                      px="xs"
                      py={5}
                      style={{
                        borderLeft: '3px solid var(--mantine-color-violet-filled)',
                        borderRadius: 4,
                        backgroundColor: 'var(--mantine-color-default-hover)',
                      }}
                    >
                      <UnstyledButton onClick={() => toggleExpand(row.key)} w="100%">
                        <Group justify="space-between" wrap="nowrap" gap="xs">
                          <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                            <Icon path={open ? mdiChevronDown : mdiChevronRight} size={0.7} />
                            <Icon path={mdiBrain} size={0.72} color="var(--mantine-color-violet-6)" />
                            <Text size="xs" fw={600} c="violet">
                              Thinking
                            </Text>
                            {!open && (
                              <Text size="xs" c="dimmed" truncate>
                                {preview}
                              </Text>
                            )}
                          </Group>
                          <Group gap={6} wrap="nowrap" style={{ flexShrink: 0 }}>
                            <Text size="11px" c="dimmed" ff="monospace">
                              ~{formatTokens(row.estTokens)} tok
                            </Text>
                            <Text size="11px" c="dimmed" ff="monospace">
                              {formatDuration(row.durationMs)}
                            </Text>
                            {row.tokPerSec && (
                              <Text size="11px" c="violet" ff="monospace">
                                {row.tokPerSec.toFixed(1)} t/s
                              </Text>
                            )}
                            <Text size="10px" c="dimmed" ff="monospace">
                              {formatRelTime(row.relMs)}
                            </Text>
                          </Group>
                        </Group>
                      </UnstyledButton>
                      {open && (
                        <Text
                          size="xs"
                          c="dimmed"
                          mt={6}
                          pt={6}
                          style={{
                            whiteSpace: 'pre-wrap',
                            borderTop: '1px solid var(--mantine-color-default-border)',
                            maxHeight: 260,
                            overflow: 'auto',
                          }}
                        >
                          {row.content}
                        </Text>
                      )}
                    </Box>
                  )
                }

                if (row.kind === 'tool') {
                  const open = Boolean(expandedKeys[row.key])
                  const compactArgs = (row.toolArgsJson || '').replace(/\s+/g, ' ').slice(0, 72)
                  return (
                    <Box
                      key={row.key}
                      px="xs"
                      py={5}
                      style={{
                        borderLeft: `3px solid var(--mantine-color-${row.pending ? 'blue' : 'teal'}-filled)`,
                        borderRadius: 4,
                        backgroundColor: 'var(--mantine-color-default-hover)',
                      }}
                    >
                      <UnstyledButton onClick={() => toggleExpand(row.key)} w="100%">
                        <Group justify="space-between" wrap="nowrap" gap="xs">
                          <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                            <Icon path={open ? mdiChevronDown : mdiChevronRight} size={0.7} />
                            {row.pending ? (
                              <Loader size={12} color="teal" />
                            ) : (
                              <Icon path={mdiWrenchOutline} size={0.72} color="var(--mantine-color-teal-6)" />
                            )}
                            <Code fz="11px" fw={600}>
                              {row.toolName}
                            </Code>
                            {compactArgs && (
                              <Text size="11px" c="dimmed" ff="monospace" truncate>
                                {compactArgs}
                              </Text>
                            )}
                          </Group>
                          <Group gap={6} wrap="nowrap" style={{ flexShrink: 0 }}>
                            {row.estTokens > 0 && (
                              <Text size="11px" c="dimmed" ff="monospace">
                                ~{formatTokens(row.estTokens)} tok
                              </Text>
                            )}
                            <Text size="11px" c={row.pending ? 'blue' : 'teal'} ff="monospace">
                              {row.pending ? '执行中...' : formatDuration(row.durationMs)}
                            </Text>
                            <Text size="10px" c="dimmed" ff="monospace">
                              {formatRelTime(row.relMs)}
                            </Text>
                          </Group>
                        </Group>
                      </UnstyledButton>
                      {open && (
                        <Stack
                          gap={6}
                          mt={6}
                          pt={6}
                          style={{ borderTop: '1px solid var(--mantine-color-default-border)' }}
                        >
                          {row.toolArgsJson && (
                            <Box>
                              <Text size="10px" c="dimmed" fw={600} mb={2}>
                                ARGS
                              </Text>
                              <Code block fz="11px" style={{ maxHeight: 140, overflow: 'auto' }}>
                                {row.toolArgsJson}
                              </Code>
                            </Box>
                          )}
                          {row.resultContent !== undefined && (
                            <Box>
                              <Text size="10px" c="dimmed" fw={600} mb={2}>
                                RESULT
                              </Text>
                              <Code block fz="11px" style={{ maxHeight: 200, overflow: 'auto' }}>
                                {row.resultContent}
                              </Code>
                            </Box>
                          )}
                        </Stack>
                      )}
                    </Box>
                  )
                }

                if (row.kind === 'error') {
                  return (
                    <Alert key={row.key} color="red" py={5} px="xs">
                      <Group justify="space-between" wrap="nowrap">
                        <Text size="xs">{row.content}</Text>
                        <Text size="10px" c="dimmed" ff="monospace">
                          {formatRelTime(row.relMs)}
                        </Text>
                      </Group>
                    </Alert>
                  )
                }

                const isSystem = row.kind === 'system' || row.kind === 'status'
                return (
                  <Box
                    key={row.key}
                    px="xs"
                    py={5}
                    style={{
                      borderLeft: `3px solid var(--mantine-color-${isSystem ? 'gray' : 'blue'}-filled)`,
                      borderRadius: 4,
                      backgroundColor: 'var(--mantine-color-default-hover)',
                    }}
                  >
                    <Group justify="space-between" mb={2} wrap="nowrap">
                      <Text size="11px" fw={600} c={isSystem ? 'dimmed' : 'blue'}>
                        {isSystem ? 'System' : 'Agent'}
                      </Text>
                      <Group gap={6} wrap="nowrap">
                        {!isSystem && row.estTokens > 0 && (
                          <Text size="11px" c="dimmed" ff="monospace">
                            ~{formatTokens(row.estTokens)} tok
                          </Text>
                        )}
                        {!isSystem && row.durationMs > 0 && (
                          <Text size="11px" c="dimmed" ff="monospace">
                            {formatDuration(row.durationMs)}
                          </Text>
                        )}
                        {!isSystem && row.tokPerSec && (
                          <Text size="11px" c="blue" ff="monospace">
                            {row.tokPerSec.toFixed(1)} t/s
                          </Text>
                        )}
                        <Text size="10px" c="dimmed" ff="monospace">
                          {formatRelTime(row.relMs)}
                        </Text>
                      </Group>
                    </Group>
                    <Text size="xs" style={{ whiteSpace: 'pre-wrap' }} c={isSystem ? 'dimmed' : undefined}>
                      {row.content}
                    </Text>
                  </Box>
                )
              })}

              {/* Live In-Progress Status Bar (Always visible while running!) */}
              {isActive && (
                <Paper
                  withBorder
                  px="xs"
                  py={6}
                  radius="sm"
                  style={{
                    borderLeft: `3px solid var(--mantine-color-${
                      liveThinking ? 'violet' : liveAssistant ? 'blue' : pendingToolName ? 'teal' : 'orange'
                    }-filled)`,
                  }}
                >
                  <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Group gap={8} wrap="nowrap">
                      <Loader
                        size={14}
                        type={liveThinking || liveAssistant ? 'dots' : 'oval'}
                        color={liveThinking ? 'violet' : liveAssistant ? 'blue' : pendingToolName ? 'teal' : 'orange'}
                      />
                      <Text
                        size="xs"
                        fw={600}
                        c={liveThinking ? 'violet' : liveAssistant ? 'blue' : pendingToolName ? 'teal' : 'orange'}
                      >
                        {liveThinking
                          ? '模型深度思考中...'
                          : liveAssistant
                            ? 'Agent 正在生成回复...'
                            : pendingToolName
                              ? `正在执行工具 ${pendingToolName}...`
                              : currentRun?.status === 'Queued'
                                ? '任务排队启动中...'
                                : `等待模型第 ${(currentRun?.turns ?? 0) + 1} 轮响应...`}
                      </Text>
                    </Group>

                    <Group gap={8} wrap="nowrap">
                      {(liveThinking || liveAssistant) && (
                        <Text size="11px" c="dimmed" ff="monospace">
                          ~{formatTokens(estimateTokens(liveThinking || liveAssistant))} tok
                          {liveWaitMs >= 500
                            ? ` · ${(estimateTokens(liveThinking || liveAssistant) / (liveWaitMs / 1000)).toFixed(1)} t/s`
                            : ''}
                        </Text>
                      )}
                      <Text size="11px" fw={600} ff="monospace" c="dimmed">
                        {formatDuration(liveWaitMs)}
                      </Text>
                    </Group>
                  </Group>

                  {liveThinking && (
                    <Text
                      size="xs"
                      c="dimmed"
                      mt={6}
                      style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}
                    >
                      {liveThinking}
                    </Text>
                  )}

                  {liveAssistant && (
                    <Text
                      size="xs"
                      mt={6}
                      style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}
                    >
                      {liveAssistant}
                    </Text>
                  )}
                </Paper>
              )}
            </Stack>
          )}
        </ScrollArea>
      </Paper>
    </Stack>
  )
}
