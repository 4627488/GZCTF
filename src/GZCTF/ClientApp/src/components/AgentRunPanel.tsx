import {
  Accordion,
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  ScrollArea,
  Select,
  Stack,
  Text,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiAlertCircleOutline,
  mdiBrain,
  mdiCheckCircleOutline,
  mdiPlay,
  mdiRobotOutline,
  mdiStop,
  mdiWrenchOutline,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useRef, useState } from 'react'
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

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight
      }
    })
  }

  const applyRunSummary = (summary: AgentRunSummaryModel, notifyIfSolved: boolean) => {
    setCurrentRun((prev) => {
      // Never let a stale non-terminal status overwrite an already-terminal run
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

  // Keep a single warm SignalR connection while the panel is mounted so JoinRun is instant (<10ms)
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

      // Ignore late stream deltas after a run has already terminated (e.g. Cancelled/Solved)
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

    // Re-join SignalR group and reconcile missed events after CDN/network WebSocket reconnect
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
        // Pre-mark already-solved historical runs so opening history doesn't re-toast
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
    refreshRuns(true)
  }, [gameId, challengeId])

  useEffect(() => {
    if (!selectedRunId) return

    let active = true
    const runId = selectedRunId

    const joinAndLoad = async () => {
      try {
        // Join SignalR group FIRST (connection is already warm!) so zero live deltas are missed
        await hubReadyRef.current
        if (active && hubRef.current && hubRef.current.state === 'Connected') {
          await hubRef.current.invoke('JoinRun', runId)
        }

        const detail = await agentApi.getRunDetail(gameId, runId)
        if (!active) return
        // Historical load should not trigger a duplicate solve toast if already solved before viewing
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
      // Optimistically mark Cancelled and clear any in-flight streaming spinners immediately
      setLiveThinking('')
      setLiveAssistant('')
      setCurrentRun((prev) => (prev && prev.id === runId ? { ...prev, status: 'Cancelled' } : prev))
      setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, status: 'Cancelled' } : r)))
      // Reconcile final persisted state from backend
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

  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Group gap="xs">
          <Button
            leftSection={<Icon path={mdiPlay} size={0.9} />}
            loading={starting}
            disabled={isActive}
            onClick={handleStart}
          >
            运行 Agent
          </Button>
          {isActive && (
            <Button
              color="red"
              variant="light"
              leftSection={<Icon path={mdiStop} size={0.9} />}
              loading={cancelling}
              onClick={handleCancel}
            >
              停止运行
            </Button>
          )}
        </Group>

        <Group gap="xs">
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
      </Group>

      {currentRun && (
        <Paper withBorder p="xs" radius="md">
          <Group justify="space-between" gap="xs">
            <Group gap="xs">
              <Badge color={statusColor(currentRun.status)} variant="light">
                {currentRun.status}
              </Badge>
              {isActive && <Loader size="xs" />}
              <Text size="xs" c="dimmed" ff="monospace">
                Model: {currentRun.model}
              </Text>
            </Group>
            <Group gap="sm">
              <Text size="xs" c="dimmed" ff="monospace">
                Turns: {currentRun.turns}
              </Text>
              <Text size="xs" c="dimmed" ff="monospace">
                Tokens: {currentRun.promptTokens + currentRun.completionTokens}
              </Text>
            </Group>
          </Group>
          {currentRun.errorMessage && (
            <Alert mt="xs" color="red" icon={<Icon path={mdiAlertCircleOutline} size={0.9} />} py={6}>
              <Text size="xs">{currentRun.errorMessage}</Text>
            </Alert>
          )}
        </Paper>
      )}

      <Paper withBorder radius="md" p="xs">
        <ScrollArea h={380} viewportRef={viewportRef} offsetScrollbars>
          {events.length === 0 && !liveThinking && !liveAssistant ? (
            <Stack align="center" justify="center" h={340} gap="xs">
              <Icon path={mdiRobotOutline} size={2} style={{ opacity: 0.4 }} />
              <Text size="sm" c="dimmed">
                点击「运行 Agent」启动自主解题，这里将实时流式展示 Agent 思考与工具调用轨迹。
              </Text>
            </Stack>
          ) : (
            <Stack gap="xs" pr="xs">
              {events.map((evt, i) => {
                if (evt.eventType === 'thinking') {
                  return (
                    <Accordion key={`${evt.seq}-${i}`} variant="contained" radius="sm">
                      <Accordion.Item value="thinking">
                        <Accordion.Control icon={<Icon path={mdiBrain} size={0.85} />}>
                          <Text size="xs" fw={600} c="violet">
                            思考过程 (Thinking)
                          </Text>
                        </Accordion.Control>
                        <Accordion.Panel>
                          <Text size="xs" style={{ whiteSpace: 'pre-wrap' }} c="dimmed">
                            {evt.content}
                          </Text>
                        </Accordion.Panel>
                      </Accordion.Item>
                    </Accordion>
                  )
                }

                if (evt.eventType === 'tool_call') {
                  return (
                    <Paper key={`${evt.seq}-${i}`} withBorder p="xs" radius="sm">
                      <Group gap="xs" mb={4}>
                        <Icon path={mdiWrenchOutline} size={0.8} />
                        <Badge size="xs" color="indigo" variant="light">
                          Tool Call: {evt.toolName}
                        </Badge>
                      </Group>
                      {evt.toolArgsJson && (
                        <Code block fz="xs" style={{ maxHeight: 160, overflow: 'auto' }}>
                          {evt.toolArgsJson}
                        </Code>
                      )}
                    </Paper>
                  )
                }

                if (evt.eventType === 'tool_result') {
                  return (
                    <Accordion key={`${evt.seq}-${i}`} variant="separated" radius="sm">
                      <Accordion.Item value="res">
                        <Accordion.Control>
                          <Text size="xs" fw={500} c="teal">
                            Tool Result: {evt.toolName}
                          </Text>
                        </Accordion.Control>
                        <Accordion.Panel>
                          <Code block fz="xs" style={{ maxHeight: 220, overflow: 'auto' }}>
                            {evt.content}
                          </Code>
                        </Accordion.Panel>
                      </Accordion.Item>
                    </Accordion>
                  )
                }

                if (evt.eventType === 'error') {
                  return (
                    <Alert key={`${evt.seq}-${i}`} color="red" py={6}>
                      <Text size="xs">{evt.content}</Text>
                    </Alert>
                  )
                }

                return (
                  <Paper key={`${evt.seq}-${i}`} withBorder p="xs" radius="sm">
                    <Badge size="xs" mb={4} color={evt.eventType === 'system' ? 'gray' : 'blue'} variant="light">
                      {evt.eventType === 'system' ? 'System' : 'Agent'}
                    </Badge>
                    <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                      {evt.content}
                    </Text>
                  </Paper>
                )
              })}

              {liveThinking && (
                <Paper withBorder p="xs" radius="sm">
                  <Group gap="xs" mb={4}>
                    <Loader size={12} color="violet" />
                    <Text size="xs" fw={600} c="violet">
                      正在思考...
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                    {liveThinking}
                  </Text>
                </Paper>
              )}

              {liveAssistant && (
                <Paper withBorder p="xs" radius="sm">
                  <Group gap="xs" mb={4}>
                    <Loader size={12} />
                    <Text size="xs" fw={600}>
                      Agent 输出中...
                    </Text>
                  </Group>
                  <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                    {liveAssistant}
                  </Text>
                </Paper>
              )}
            </Stack>
          )}
        </ScrollArea>
      </Paper>
    </Stack>
  )
}
