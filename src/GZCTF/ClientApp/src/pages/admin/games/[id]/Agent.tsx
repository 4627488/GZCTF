import {
  Accordion,
  ActionIcon,
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Modal,
  Paper,
  ScrollArea,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiAlertCircleOutline,
  mdiBrain,
  mdiCheck,
  mdiEyeOutline,
  mdiMagnify,
  mdiRefresh,
  mdiRobotOutline,
  mdiStop,
  mdiWrenchOutline,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import dayjs from 'dayjs'
import { FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams } from 'react-router'
import { WithGameEditTab } from '@Components/admin/WithGameEditTab'
import {
  AdminAgentRunDetailModel,
  AdminAgentRunSummaryModel,
  agentApi,
  AgentRunSummaryModel,
  AgentTraceEventModel,
  createAgentHubConnection,
} from '@Utils/AgentApi'
import { showErrorMsg } from '@Utils/Shared'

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

const formatDuration = (start?: string | null, end?: string | null) => {
  if (!start) return '-'
  const s = dayjs(start)
  const e = end ? dayjs(end) : dayjs()
  const sec = Math.max(0, e.diff(s, 'second', true))
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m ${Math.floor(sec % 60)}s`
}

const AdminGameAgentPage: FC = () => {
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

  // Subscribe to SignalR live stream when inspecting an active run
  useEffect(() => {
    if (!detailOpened || !detail) return
    const isActive = detail.status === 'Queued' || detail.status === 'Running'
    if (!isActive) return

    let active = true
    const runId = detail.id
    const conn = createAgentHubConnection()

    conn.on('ReceiveTraceEvent', (evt: AgentTraceEventModel) => {
      if (!active || evt.agentRunId !== runId) return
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
    })

    conn.on('ReceiveRunStatus', (summary: AgentRunSummaryModel) => {
      if (!active || summary.id !== runId) return
      setDetail((prev) => (prev ? { ...prev, ...summary } : prev))
      setRuns((prev) => prev.map((r) => (r.id === summary.id ? { ...r, ...summary } : r)))
    })

    conn
      .start()
      .then(() => active && conn.invoke('JoinRun', runId))
      .catch(() => {})

    return () => {
      active = false
      conn.stop().catch(() => {})
    }
  }, [detailOpened, detail?.id, detail?.status])

  const openDetail = async (runId: string) => {
    setDetailOpened(true)
    setDetailLoading(true)
    setLiveThinking('')
    setLiveAssistant('')
    try {
      const data = await agentApi.adminGetRunDetail(gameId, runId)
      setDetail(data)
      setEvents(data.events)
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setDetailLoading(false)
    }
  }

  const handleCancel = async (runId: string) => {
    try {
      await agentApi.adminCancelRun(gameId, runId)
      showNotification({
        color: 'teal',
        message: '已发送中止指令',
        icon: <Icon path={mdiCheck} size={1} />,
      })
      loadRuns()
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  const totalTokens = runs.reduce((acc, r) => acc + r.promptTokens + r.completionTokens, 0)
  const solvedCount = runs.filter((r) => r.status === 'Solved').length
  const activeCount = runs.filter((r) => r.status === 'Running' || r.status === 'Queued').length

  return (
    <WithGameEditTab
      isLoading={loading}
      head={
        <>
          <Group gap="xs">
            <TextInput
              placeholder="搜索队伍或题目..."
              leftSection={<Icon path={mdiMagnify} size={0.9} />}
              value={keyword}
              onChange={(e) => setKeyword(e.currentTarget.value)}
              onKeyDown={(e) => e.key === 'Enter' && loadRuns()}
              w="15rem"
            />
            <Select
              placeholder="全部状态"
              clearable
              w="10rem"
              value={statusFilter}
              onChange={setStatusFilter}
              data={['Queued', 'Running', 'Solved', 'Failed', 'Timeout', 'Cancelled']}
            />
          </Group>
          <Group gap="xs">
            <Badge variant="light" color="blue">
              总运行: {runs.length}
            </Badge>
            <Badge variant="light" color="teal">
              已解出: {solvedCount}
            </Badge>
            <Badge variant="light" color="orange">
              运行中: {activeCount}
            </Badge>
            <Badge variant="light" color="violet">
              总 Token: {totalTokens.toLocaleString()}
            </Badge>
            <Button leftSection={<Icon path={mdiRefresh} size={0.9} />} onClick={loadRuns}>
              刷新
            </Button>
          </Group>
        </>
      }
    >
      <ScrollArea h="calc(100vh - 180px)" offsetScrollbars>
        {runs.length === 0 ? (
          <Paper withBorder p="xl" ta="center">
            <Stack align="center" gap="xs">
              <Icon path={mdiRobotOutline} size={2} style={{ opacity: 0.4 }} />
              <Text c="dimmed">暂无 Agent 运行记录</Text>
            </Stack>
          </Paper>
        ) : (
          <Table striped highlightOnHover withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>队伍 / 触发者</Table.Th>
                <Table.Th>题目</Table.Th>
                <Table.Th>状态</Table.Th>
                <Table.Th>模型</Table.Th>
                <Table.Th>轮次 / 事件</Table.Th>
                <Table.Th>Tokens (入 / 出)</Table.Th>
                <Table.Th>耗时 / 创建时间</Table.Th>
                <Table.Th>操作</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {runs.map((run) => {
                const isActive = run.status === 'Queued' || run.status === 'Running'
                return (
                  <Table.Tr key={run.id}>
                    <Table.Td>
                      <Stack gap={0}>
                        <Text size="sm" fw={600}>
                          {run.teamName}
                        </Text>
                        <Text size="xs" c="dimmed">
                          {run.triggeredByUserName || '-'}
                        </Text>
                      </Stack>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{run.challengeTitle}</Text>
                    </Table.Td>
                    <Table.Td>
                      <Group gap={6} wrap="nowrap">
                        <Badge color={statusColor(run.status)} variant="light">
                          {run.status}
                        </Badge>
                        {isActive && <Loader size={12} />}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Code fz="xs">{run.model}</Code>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" ff="monospace">
                        {run.turns} turns / {run.eventCount} evts
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" ff="monospace">
                        {run.promptTokens.toLocaleString()} / {run.completionTokens.toLocaleString()}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Stack gap={0}>
                        <Text size="xs" ff="monospace">
                          {formatDuration(run.startedAtUtc, run.finishedAtUtc)}
                        </Text>
                        <Text size="xs" c="dimmed">
                          {dayjs(run.createdAtUtc).format('MM-DD HH:mm:ss')}
                        </Text>
                      </Stack>
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <Tooltip label="查看完整轨迹与配置">
                          <ActionIcon variant="light" color="blue" onClick={() => openDetail(run.id)}>
                            <Icon path={mdiEyeOutline} size={0.9} />
                          </ActionIcon>
                        </Tooltip>
                        {isActive && (
                          <Tooltip label="强制中止">
                            <ActionIcon variant="light" color="red" onClick={() => handleCancel(run.id)}>
                              <Icon path={mdiStop} size={0.9} />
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
      </ScrollArea>

      <Modal
        opened={detailOpened}
        onClose={() => setDetailOpened(false)}
        size="xl"
        title={
          <Group gap="xs">
            <Icon path={mdiRobotOutline} size={1} />
            <Title order={4}>
              {detail ? `${detail.teamName} · ${detail.challengeTitle}` : 'Agent 运行详情'}
            </Title>
            {detail && (
              <Badge color={statusColor(detail.status)} variant="light">
                {detail.status}
              </Badge>
            )}
          </Group>
        }
      >
        {detailLoading || !detail ? (
          <Group justify="center" py="xl">
            <Loader />
          </Group>
        ) : (
          <Stack gap="sm">
            <Paper withBorder p="xs" radius="md">
              <Group justify="space-between" wrap="wrap" gap="xs">
                <Text size="xs" ff="monospace">
                  Run ID: {detail.id}
                </Text>
                <Group gap="sm">
                  <Text size="xs" ff="monospace">
                    Model: {detail.model}
                  </Text>
                  <Text size="xs" ff="monospace">
                    Turns: {detail.turns}
                  </Text>
                  <Text size="xs" ff="monospace">
                    Tokens: {detail.promptTokens} + {detail.completionTokens}
                  </Text>
                  <Text size="xs" ff="monospace">
                    耗时: {formatDuration(detail.startedAtUtc, detail.finishedAtUtc)}
                  </Text>
                </Group>
              </Group>
              {detail.errorMessage && (
                <Alert mt="xs" color="red" icon={<Icon path={mdiAlertCircleOutline} size={0.9} />} py={6}>
                  <Text size="xs">{detail.errorMessage}</Text>
                </Alert>
              )}
            </Paper>

            <Accordion variant="contained" radius="sm">
              <Accordion.Item value="prompt">
                <Accordion.Control>
                  <Text size="xs" fw={600}>
                    队伍全局 System Prompt
                  </Text>
                </Accordion.Control>
                <Accordion.Panel>
                  <Code block fz="xs" style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto' }}>
                    {detail.systemPrompt}
                  </Code>
                </Accordion.Panel>
              </Accordion.Item>
              <Accordion.Item value="tools">
                <Accordion.Control>
                  <Text size="xs" fw={600}>
                    队伍自定义 WASM 工具 ({detail.tools.length})
                  </Text>
                </Accordion.Control>
                <Accordion.Panel>
                  {detail.tools.length === 0 ? (
                    <Text size="xs" c="dimmed">
                      未上传自定义 WASM 工具（仅使用内置工具）
                    </Text>
                  ) : (
                    <Stack gap={6}>
                      {detail.tools.map((tool) => (
                        <Paper key={tool.id} withBorder p="xs" radius="sm">
                          <Group justify="space-between" mb={2}>
                            <Group gap={6}>
                              <Code fw={600} fz="xs">
                                {tool.name}
                              </Code>
                              <Badge size="xs" color={tool.isEnabled ? 'teal' : 'gray'} variant="light">
                                {tool.isEnabled ? '已启用' : '已禁用'}
                              </Badge>
                            </Group>
                            <Text size="xs" c="dimmed" ff="monospace">
                              {tool.fileName} ({(tool.fileSize / 1024).toFixed(1)} KB)
                            </Text>
                          </Group>
                          <Text size="xs" c="dimmed">
                            {tool.description}
                          </Text>
                        </Paper>
                      ))}
                    </Stack>
                  )}
                </Accordion.Panel>
              </Accordion.Item>
            </Accordion>

            <Paper withBorder radius="md" p="xs">
              <ScrollArea h={420} offsetScrollbars>
                <Stack gap="xs" pr="xs">
                  {events.map((evt, i) => {
                    if (evt.eventType === 'thinking') {
                      return (
                        <Accordion key={`${evt.seq}-${i}`} variant="contained" radius="sm">
                          <Accordion.Item value="thinking">
                            <Accordion.Control icon={<Icon path={mdiBrain} size={0.85} />}>
                              <Group justify="space-between" pr="xs">
                                <Text size="xs" fw={600} c="violet">
                                  #{evt.seq} 思考过程 (Thinking)
                                </Text>
                                <Text size="xs" c="dimmed" ff="monospace">
                                  {dayjs(evt.timestampUtc).format('HH:mm:ss')}
                                </Text>
                              </Group>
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
                          <Group justify="space-between" mb={4}>
                            <Group gap="xs">
                              <Icon path={mdiWrenchOutline} size={0.8} />
                              <Badge size="xs" color="indigo" variant="light">
                                #{evt.seq} Tool Call: {evt.toolName}
                              </Badge>
                            </Group>
                            <Text size="xs" c="dimmed" ff="monospace">
                              {dayjs(evt.timestampUtc).format('HH:mm:ss')}
                            </Text>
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
                              <Group justify="space-between" pr="xs">
                                <Text size="xs" fw={500} c="teal">
                                  #{evt.seq} Tool Result: {evt.toolName}
                                </Text>
                                <Text size="xs" c="dimmed" ff="monospace">
                                  {dayjs(evt.timestampUtc).format('HH:mm:ss')}
                                </Text>
                              </Group>
                            </Accordion.Control>
                            <Accordion.Panel>
                              <Code block fz="xs" style={{ maxHeight: 240, overflow: 'auto' }}>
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
                          <Text size="xs">
                            #{evt.seq} {evt.content}
                          </Text>
                        </Alert>
                      )
                    }

                    return (
                      <Paper key={`${evt.seq}-${i}`} withBorder p="xs" radius="sm">
                        <Group justify="space-between" mb={4}>
                          <Badge size="xs" color={evt.eventType === 'system' ? 'gray' : 'blue'} variant="light">
                            #{evt.seq} {evt.eventType === 'system' ? 'System' : 'Agent'}
                          </Badge>
                          <Text size="xs" c="dimmed" ff="monospace">
                            {dayjs(evt.timestampUtc).format('HH:mm:ss')}
                          </Text>
                        </Group>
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
                          实时思考中...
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
                          Agent 实时输出中...
                        </Text>
                      </Group>
                      <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                        {liveAssistant}
                      </Text>
                    </Paper>
                  )}
                </Stack>
              </ScrollArea>
            </Paper>
          </Stack>
        )}
      </Modal>
    </WithGameEditTab>
  )
}

export default AdminGameAgentPage
