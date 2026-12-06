import {
  Alert,
  Badge,
  Box,
  Code,
  Group,
  Loader,
  Paper,
  Progress,
  ScrollArea,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import {
  mdiAlertCircleOutline,
  mdiBrain,
  mdiChevronDown,
  mdiChevronRight,
  mdiRobotOutline,
  mdiWrenchOutline,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useMemo, useRef, useState } from 'react'
import { AgentRunSummaryModel, AgentTraceEventModel } from '@Utils/AgentApi'

export const agentStatusColor = (status?: string) => {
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

export const isTerminalAgentStatus = (status?: string) =>
  status === 'Solved' || status === 'Failed' || status === 'Timeout' || status === 'Cancelled'

export const mergeAgentEventsBySeq = (existing: AgentTraceEventModel[], incoming: AgentTraceEventModel[]) => {
  const bySeq = new Map<number, AgentTraceEventModel>()
  for (const e of existing) bySeq.set(e.seq, e)
  for (const e of incoming) bySeq.set(e.seq, e)
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq)
}

export const formatAgentDuration = (ms: number): string => {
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

export interface AgentTraceViewProps {
  run: AgentRunSummaryModel | null
  events: AgentTraceEventModel[]
  liveThinking?: string
  liveAssistant?: string
  height?: number
  emptyText?: string
}

export const AgentTraceView: FC<AgentTraceViewProps> = ({
  run,
  events,
  liveThinking = '',
  liveAssistant = '',
  height = 400,
  emptyText = '点击「运行 Agent」启动自主解题，这里将实时展示时间分布、Token 速率与执行轨迹。',
}) => {
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({})
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const viewportRef = useRef<HTMLDivElement>(null)

  const isActive = run?.status === 'Queued' || run?.status === 'Running'

  useEffect(() => {
    setExpandedKeys({})
  }, [run?.id])

  useEffect(() => {
    if (!isActive) return
    setNowMs(Date.now())
    const tick = window.setInterval(() => setNowMs(Date.now()), 500)
    return () => window.clearInterval(tick)
  }, [isActive])

  useEffect(() => {
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight
      }
    })
  }, [events.length, liveThinking, liveAssistant])

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const { rows, breakdown, pendingToolName } = useMemo(() => {
    const startMs = run?.startedAtUtc
      ? new Date(run.startedAtUtc).getTime()
      : run?.createdAtUtc
        ? new Date(run.createdAtUtc).getTime()
        : events[0]
          ? new Date(events[0].timestampUtc).getTime()
          : nowMs

    const endMs = run?.finishedAtUtc
      ? new Date(run.finishedAtUtc).getTime()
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
  }, [run, events, isActive, liveThinking, liveAssistant, nowMs])

  const llmMs = breakdown.thinkingMs + breakdown.assistantMs
  const overallSpeed = useMemo(() => {
    if (!run || run.completionTokens <= 0) return null
    const denomSec = Math.max(0.5, (llmMs > 500 ? llmMs : breakdown.totalMs) / 1000)
    return run.completionTokens / denomSec
  }, [run, llmMs, breakdown.totalMs])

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
      {run && (
        <Paper withBorder p="xs" radius="md">
          <Group justify="space-between" gap="xs" wrap="wrap" mb={6}>
            <Group gap={6}>
              <Badge size="sm" color={agentStatusColor(run.status)} variant="light">
                {run.status}
              </Badge>
              {isActive && <Loader size={12} />}
              <Text size="xs" c="dimmed" ff="monospace">
                {run.model}
              </Text>
              <Text size="xs" c="dimmed">
                ·
              </Text>
              <Text size="xs" fw={600} ff="monospace">
                {formatAgentDuration(breakdown.totalMs)}
              </Text>
            </Group>

            <Group gap="sm" wrap="wrap">
              <Text size="xs" c="dimmed" ff="monospace">
                Turns: <b>{run.turns}</b>
              </Text>
              <Tooltip
                label={`Prompt: ${run.promptTokens.toLocaleString()} / Completion: ${run.completionTokens.toLocaleString()}`}
              >
                <Text size="xs" c="dimmed" ff="monospace">
                  Tokens: <b>{formatTokens(run.promptTokens)}</b>↑ / <b>{formatTokens(run.completionTokens)}</b>↓
                </Text>
              </Tooltip>
              {overallSpeed !== null && (
                <Badge size="xs" variant="outline" color="violet" ff="monospace">
                  {overallSpeed.toFixed(1)} tok/s
                </Badge>
              )}
            </Group>
          </Group>

          <Progress.Root size={10} radius="sm">
            {segments.map((seg) => {
              const value = pct(seg.ms)
              if (value <= 0) return null
              return (
                <Tooltip key={seg.key} label={`${seg.label}: ${formatAgentDuration(seg.ms)} (${value.toFixed(1)}%)`}>
                  <Progress.Section
                    value={value}
                    color={seg.color}
                    animated={
                      isActive &&
                      ((seg.key === 'thinking' && Boolean(liveThinking)) ||
                        (seg.key === 'assistant' && Boolean(liveAssistant)) ||
                        (seg.key === 'tool' && Boolean(pendingToolName)) ||
                        (seg.key === 'wait' && !liveThinking && !liveAssistant && !pendingToolName))
                    }
                  />
                </Tooltip>
              )
            })}
          </Progress.Root>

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
                  {seg.label} {formatAgentDuration(seg.ms)} ({pct(seg.ms).toFixed(0)}%)
                </Text>
              </Group>
            ))}
          </Group>

          {run.errorMessage && (
            <Alert mt="xs" color="red" icon={<Icon path={mdiAlertCircleOutline} size={0.85} />} py={4}>
              <Text size="xs">{run.errorMessage}</Text>
            </Alert>
          )}
        </Paper>
      )}

      <Paper withBorder radius="md" p="xs">
        <ScrollArea h={height} viewportRef={viewportRef} offsetScrollbars>
          {rows.length === 0 && !isActive && !liveThinking && !liveAssistant ? (
            <Stack align="center" justify="center" h={Math.max(160, height - 40)} gap="xs">
              <Icon path={mdiRobotOutline} size={1.8} style={{ opacity: 0.35 }} />
              <Text size="sm" c="dimmed">
                {emptyText}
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
                              {formatAgentDuration(row.durationMs)}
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
                              {row.pending ? '执行中...' : formatAgentDuration(row.durationMs)}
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
                            {formatAgentDuration(row.durationMs)}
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
                              : run?.status === 'Queued'
                                ? '任务排队启动中...'
                                : `等待模型第 ${(run?.turns ?? 0) + 1} 轮响应...`}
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
                        {formatAgentDuration(liveWaitMs)}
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
                    <Text size="xs" mt={6} style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>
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
