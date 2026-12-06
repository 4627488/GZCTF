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
  selectedRunIdRef.current = selectedRunId

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = viewportRef.current.scrollHeight
      }
    })
  }

  // Keep a single warm SignalR connection while the panel is mounted so JoinRun is instant (<10ms)
  useEffect(() => {
    const conn = createAgentHubConnection()
    hubRef.current = conn

    conn.on('ReceiveTraceEvent', (evt: AgentTraceEventModel) => {
      if (evt.agentRunId !== selectedRunIdRef.current) return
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
        setEvents((prev) => [...prev, evt])
      }
      scrollToBottom()
    })

    conn.on('ReceiveRunStatus', (summary: AgentRunSummaryModel) => {
      if (summary.id !== selectedRunIdRef.current) return
      setCurrentRun(summary)
      setRuns((prev) => prev.map((r) => (r.id === summary.id ? summary : r)))
      if (summary.status === 'Solved') {
        showNotification({
          color: 'teal',
          title: 'Agent 解题成功！',
          message: `Agent 在第 ${summary.turns} 轮成功提交 Flag。`,
          icon: <Icon path={mdiCheckCircleOutline} size={1} />,
        })
        onSolved?.()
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
  }, [])

  const refreshRuns = async (autoSelectLatest = false) => {
    try {
      const list = await agentApi.listChallengeRuns(gameId, challengeId)
      setRuns(list)
      if (autoSelectLatest && list.length > 0 && !selectedRunId) {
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
        if (active && hubRef.current) {
          await hubRef.current.invoke('JoinRun', runId)
        }

        const detail = await agentApi.getRunDetail(gameId, runId)
        if (!active) return
        setCurrentRun(detail)
        setEvents((prev) => (detail.events.length >= prev.length ? detail.events : prev))
        scrollToBottom()
      } catch (e) {
        console.warn('AgentHub join/load failed:', e)
      }
    }

    joinAndLoad()

    return () => {
      active = false
      hubRef.current?.invoke('LeaveRun', runId).catch(() => {})
    }
  }, [gameId, selectedRunId])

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
    setCancelling(true)
    try {
      await agentApi.cancelRun(gameId, selectedRunId)
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setCancelling(false)
    }
  }

  const isActive = currentRun?.status === 'Queued' || currentRun?.status === 'Running'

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
