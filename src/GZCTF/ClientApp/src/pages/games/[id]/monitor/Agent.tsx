import {
  ActionIcon,
  Badge,
  Button,
  Code,
  Group,
  Modal,
  Paper,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiCheck,
  mdiChevronDown,
  mdiChevronRight,
  mdiEyeOutline,
  mdiMagnify,
  mdiRefresh,
  mdiRobotOutline,
  mdiStop,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import dayjs from 'dayjs'
import { FC, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams } from 'react-router'
import {
  agentStatusColor,
  AgentTraceView,
  formatAgentDuration,
  isTerminalAgentStatus,
  mergeAgentEventsBySeq,
} from '@Components/AgentTraceView'
import { WithGameMonitor } from '@Components/WithGameMonitor'
import {
  AdminAgentRunDetailModel,
  AdminAgentRunSummaryModel,
  agentApi,
  AgentRunSummaryModel,
  AgentTraceEventModel,
  createAgentHubConnection,
} from '@Utils/AgentApi'
import { showErrorMsg } from '@Utils/Shared'

const GameMonitorAgentPage: FC = () => {
  const { id } = useParams()
  const gameId = parseInt(id ?? '-1')
  const { t } = useTranslation()

  const [runs, setRuns] = useState<AdminAgentRunSummaryModel[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')

  const [detailOpened, setDetailOpened] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detail, setDetail] = useState<AdminAgentRunDetailModel | null>(null)
  const [events, setEvents] = useState<AgentTraceEventModel[]>([])
  const [liveThinking, setLiveThinking] = useState('')
  const [liveAssistant, setLiveAssistant] = useState('')
  const [configOpen, setConfigOpen] = useState(false)

  const detailRef = useRef<AdminAgentRunDetailModel | null>(null)
  detailRef.current = detail

  const loadRuns = async () => {
    if (gameId <= 0) return
    setLoading(true)
    try {
      const list = await agentApi.adminListRuns(gameId, {
        status: statusFilter || undefined,
        keyword: keyword.trim() || undefined,
        count: 150,
      })
      setRuns(list)
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadRuns()
  }, [gameId, statusFilter])

  const detailIsActive = Boolean(detail && (detail.status === 'Queued' || detail.status === 'Running'))

  // Live SignalR subscription when inspecting an active run
  useEffect(() => {
    if (!detailOpened || !detail || !detailIsActive) return

    let active = true
    const runId = detail.id
    const conn = createAgentHubConnection()

    conn.on('ReceiveTraceEvent', (evt: AgentTraceEventModel) => {
      if (!active || evt.agentRunId !== runId) return
      const isStreamDelta =
        evt.eventType === 'thinking_chunk' ||
        evt.eventType === 'assistant_chunk' ||
        evt.eventType === 'thinking_delta' ||
        evt.eventType === 'assistant_delta'
      if (isStreamDelta && isTerminalAgentStatus(detailRef.current?.status)) return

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
        setEvents((prev) => mergeAgentEventsBySeq(prev, [evt]))
      }
    })

    conn.on('ReceiveRunStatus', (summary: AgentRunSummaryModel) => {
      if (!active || summary.id !== runId) return
      setDetail((prev) => (prev ? { ...prev, ...summary } : prev))
      setRuns((prev) => prev.map((r) => (r.id === summary.id ? { ...r, ...summary } : r)))
      if (isTerminalAgentStatus(summary.status)) {
        setLiveThinking('')
        setLiveAssistant('')
      }
    })

    conn.onreconnected(async () => {
      if (!active) return
      try {
        await conn.invoke('JoinRun', runId)
        const latest = await agentApi.adminGetRunDetail(gameId, runId)
        if (!active) return
        setDetail(latest)
        setEvents((prev) => mergeAgentEventsBySeq(prev, latest.events))
      } catch {
        // Ignore transient reconnect error
      }
    })

    conn
      .start()
      .then(() => active && conn.invoke('JoinRun', runId))
      .catch(() => {})

    return () => {
      active = false
      if (conn.state === 'Connected') {
        conn.invoke('LeaveRun', runId).catch(() => {})
      }
      conn.stop().catch(() => {})
    }
  }, [detailOpened, detail?.id, detailIsActive, gameId])

  // Reconciliation poll while inspecting an active run
  useEffect(() => {
    if (!detailOpened || !detail || !detailIsActive) return
    let cancelled = false
    const runId = detail.id

    const timer = window.setInterval(async () => {
      try {
        const latest = await agentApi.adminGetRunDetail(gameId, runId)
        if (cancelled || detailRef.current?.id !== runId) return
        setDetail(latest)
        setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, ...latest } : r)))
        setEvents((prev) => {
          const merged = mergeAgentEventsBySeq(prev, latest.events)
          return merged.length !== prev.length ? merged : prev
        })
        if (isTerminalAgentStatus(latest.status)) {
          setLiveThinking('')
          setLiveAssistant('')
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 2500)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [detailOpened, detail?.id, detailIsActive, gameId])

  const openDetail = async (runId: string) => {
    setDetailOpened(true)
    setDetailLoading(true)
    setDetail(null)
    setEvents([])
    setLiveThinking('')
    setLiveAssistant('')
    setConfigOpen(false)
    try {
      const data = await agentApi.adminGetRunDetail(gameId, runId)
      setDetail(data)
      setEvents(data.events)
    } catch (e) {
      showErrorMsg(e, t)
      setDetailOpened(false)
    } finally {
      setDetailLoading(false)
    }
  }

  const handleForceCancel = async (runId: string) => {
    try {
      await agentApi.adminCancelRun(gameId, runId)
      showNotification({
        color: 'teal',
        message: '已强制终止该 Agent 运行',
        icon: <Icon path={mdiCheck} size={1} />,
      })
      setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, status: 'Cancelled' } : r)))
      if (detail?.id === runId) {
        setDetail((prev) => (prev ? { ...prev, status: 'Cancelled' } : prev))
        setLiveThinking('')
        setLiveAssistant('')
      }
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  return (
    <WithGameMonitor isLoading={loading}>
      <Stack gap="md">
        <Paper withBorder p="sm" radius="md">
          <Group justify="space-between" wrap="wrap" gap="sm">
            <Group gap="xs">
              <Icon path={mdiRobotOutline} size={1.05} />
              <Title order={4}>Agent 运行轨迹监控</Title>
              <Badge variant="light" color="violet">
                共 {runs.length} 条记录
              </Badge>
            </Group>

            <Group gap="xs" wrap="wrap">
              <TextInput
                size="xs"
                w={220}
                placeholder="搜索队伍名 / 题目名..."
                leftSection={<Icon path={mdiMagnify} size={0.75} />}
                value={keyword}
                onChange={(e) => setKeyword(e.currentTarget.value)}
                onKeyDown={(e) => e.key === 'Enter' && loadRuns()}
              />
              <Select
                size="xs"
                w={140}
                clearable
                placeholder="按状态筛选"
                value={statusFilter}
                onChange={setStatusFilter}
                data={[
                  { value: 'Running', label: 'Running' },
                  { value: 'Queued', label: 'Queued' },
                  { value: 'Solved', label: 'Solved' },
                  { value: 'Failed', label: 'Failed' },
                  { value: 'Timeout', label: 'Timeout' },
                  { value: 'Cancelled', label: 'Cancelled' },
                ]}
              />
              <Button size="xs" variant="light" leftSection={<Icon path={mdiRefresh} size={0.75} />} onClick={loadRuns}>
                刷新
              </Button>
            </Group>
          </Group>
        </Paper>

        <Paper withBorder radius="md" style={{ overflow: 'hidden' }}>
          {runs.length === 0 ? (
            <Stack align="center" justify="center" py="3rem" gap="xs">
              <Icon path={mdiRobotOutline} size={2} style={{ opacity: 0.3 }} />
              <Text size="sm" c="dimmed">
                暂无 Agent 运行轨迹记录
              </Text>
            </Stack>
          ) : (
            <Table striped highlightOnHover verticalSpacing="xs" fz="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>状态</Table.Th>
                  <Table.Th>队伍 / 触发者</Table.Th>
                  <Table.Th>题目</Table.Th>
                  <Table.Th>轮次 / 事件</Table.Th>
                  <Table.Th>Tokens (↑ / ↓)</Table.Th>
                  <Table.Th>耗时</Table.Th>
                  <Table.Th>开始时间</Table.Th>
                  <Table.Th ta="right">操作</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {runs.map((r) => {
                  const active = r.status === 'Queued' || r.status === 'Running'
                  const durMs = r.startedAtUtc
                    ? Math.max(0, (r.finishedAtUtc ? dayjs(r.finishedAtUtc) : dayjs()).diff(dayjs(r.startedAtUtc)))
                    : 0
                  return (
                    <Table.Tr key={r.id}>
                      <Table.Td>
                        <Badge size="xs" color={agentStatusColor(r.status)} variant="light">
                          {r.status}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" fw={600}>
                          {r.teamName}
                        </Text>
                        {r.triggeredByUserName && (
                          <Text size="11px" c="dimmed">
                            @{r.triggeredByUserName}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs">{r.challengeTitle}</Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" ff="monospace">
                          {r.turns}t / {r.eventCount}e
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" ff="monospace">
                          {r.promptTokens.toLocaleString()} / {r.completionTokens.toLocaleString()}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" ff="monospace">
                          {r.startedAtUtc ? formatAgentDuration(durMs) : '-'}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed" ff="monospace">
                          {dayjs(r.createdAtUtc).format('MM-DD HH:mm:ss')}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4} justify="flex-end" wrap="nowrap">
                          <Tooltip label="查看详细轨迹">
                            <ActionIcon size="sm" variant="subtle" color="blue" onClick={() => openDetail(r.id)}>
                              <Icon path={mdiEyeOutline} size={0.8} />
                            </ActionIcon>
                          </Tooltip>
                          {active && (
                            <Tooltip label="强制停止">
                              <ActionIcon
                                size="sm"
                                variant="subtle"
                                color="red"
                                onClick={() => handleForceCancel(r.id)}
                              >
                                <Icon path={mdiStop} size={0.8} />
                              </ActionIcon>
                            </Tooltip>
                          )}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  )
                })}
              </Table.Tbody>
            </Table>
          )}
        </Paper>
      </Stack>

      {/* Run Detail Modal — reuses the exact same AgentTraceView component! */}
      <Modal
        opened={detailOpened}
        onClose={() => setDetailOpened(false)}
        size="xl"
        title={
          detail ? (
            <Group gap="xs" wrap="wrap">
              <Icon path={mdiRobotOutline} size={0.95} />
              <Text fw={600} size="sm">
                {detail.teamName} · {detail.challengeTitle}
              </Text>
              <Badge size="xs" color={agentStatusColor(detail.status)} variant="light">
                {detail.status}
              </Badge>
              {detail.triggeredByUserName && (
                <Text size="xs" c="dimmed">
                  (@{detail.triggeredByUserName})
                </Text>
              )}
            </Group>
          ) : (
            '加载 Agent 轨迹中...'
          )
        }
      >
        {detailLoading || !detail ? (
          <Text size="sm" c="dimmed" ta="center" py="xl">
            正在加载轨迹详情...
          </Text>
        ) : (
          <Stack gap="sm">
            {/* Compact Audit Meta Bar: System Prompt & Tools Snapshot + Force Stop */}
            <Paper withBorder p="xs" radius="md">
              <Group justify="space-between" wrap="wrap" gap="xs">
                <UnstyledButton onClick={() => setConfigOpen((v) => !v)}>
                  <Group gap={6}>
                    <Icon path={configOpen ? mdiChevronDown : mdiChevronRight} size={0.75} />
                    <Text size="xs" fw={600}>
                      审计快照：队伍 System Prompt 与已启用工具 ({detail.tools.length})
                    </Text>
                  </Group>
                </UnstyledButton>

                {detailIsActive && (
                  <Button
                    size="xs"
                    color="red"
                    variant="light"
                    leftSection={<Icon path={mdiStop} size={0.75} />}
                    onClick={() => handleForceCancel(detail.id)}
                  >
                    强制停止
                  </Button>
                )}
              </Group>

              {configOpen && (
                <Stack gap="xs" mt="xs" pt="xs" style={{ borderTop: '1px solid var(--mantine-color-default-border)' }}>
                  <Code block fz="11px" style={{ maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                    {detail.systemPrompt || '(使用默认 System Prompt)'}
                  </Code>
                  {detail.tools.length > 0 && (
                    <Group gap="xs" wrap="wrap">
                      {detail.tools.map((tool) => (
                        <Badge key={tool.id} size="xs" variant="light" color={tool.isEnabled ? 'teal' : 'gray'}>
                          {tool.name} ({(tool.fileSize / 1024).toFixed(1)} KB)
                        </Badge>
                      ))}
                    </Group>
                  )}
                </Stack>
              )}
            </Paper>

            {/* Reused Challenge AgentTraceView */}
            <AgentTraceView
              run={detail}
              events={events}
              liveThinking={liveThinking}
              liveAssistant={liveAssistant}
              height={440}
              emptyText="该次运行暂无轨迹事件。"
            />
          </Stack>
        )}
      </Modal>
    </WithGameMonitor>
  )
}

export default GameMonitorAgentPage
