import { Button, Group, Select, Stack } from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import { mdiCheckCircleOutline, mdiPlay, mdiStop } from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AgentTraceView,
  isTerminalAgentStatus,
  mergeAgentEventsBySeq,
} from '@Components/AgentTraceView'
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

  const hubRef = useRef<ReturnType<typeof createAgentHubConnection> | null>(null)
  const hubReadyRef = useRef<Promise<void> | null>(null)
  const selectedRunIdRef = useRef<string | null>(null)
  const currentStatusRef = useRef<string | undefined>(undefined)
  const onSolvedRef = useRef(onSolved)
  const notifiedSolvedIdsRef = useRef<Set<string>>(new Set())
  selectedRunIdRef.current = selectedRunId
  currentStatusRef.current = currentRun?.status
  onSolvedRef.current = onSolved

  const applyRunSummary = (summary: AgentRunSummaryModel, notifyIfSolved: boolean) => {
    setCurrentRun((prev) => {
      if (prev && prev.id === summary.id && isTerminalAgentStatus(prev.status) && !isTerminalAgentStatus(summary.status)) {
        return prev
      }
      return summary
    })
    setRuns((prev) => {
      const exists = prev.some((r) => r.id === summary.id)
      if (!exists) return [summary, ...prev]
      return prev.map((r) => {
        if (r.id !== summary.id) return r
        if (isTerminalAgentStatus(r.status) && !isTerminalAgentStatus(summary.status)) return r
        return summary
      })
    })
    if (isTerminalAgentStatus(summary.status)) {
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

      if (isStreamDelta && isTerminalAgentStatus(currentStatusRef.current)) return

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
        setEvents((prev) => mergeAgentEventsBySeq(prev, detail.events))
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
    refreshRuns(true)
  }, [gameId, challengeId])

  useEffect(() => {
    if (!selectedRunId) return

    let active = true
    const runId = selectedRunId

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
        setEvents((prev) => mergeAgentEventsBySeq(prev, detail.events))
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
          const merged = mergeAgentEventsBySeq(prev, detail.events)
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
      setLiveThinking('')
      setLiveAssistant('')
      setCurrentRun((prev) => (prev && prev.id === runId ? { ...prev, status: 'Cancelled' } : prev))
      setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, status: 'Cancelled' } : r)))
      const detail = await agentApi.getRunDetail(gameId, runId).catch(() => null)
      if (detail && selectedRunIdRef.current === runId) {
        applyRunSummary(detail, false)
        setEvents((prev) => mergeAgentEventsBySeq(prev, detail.events))
      }
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setCancelling(false)
    }
  }

  return (
    <Stack gap="xs">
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

      <AgentTraceView
        run={currentRun}
        events={events}
        liveThinking={liveThinking}
        liveAssistant={liveAssistant}
        height={400}
      />
    </Stack>
  )
}
