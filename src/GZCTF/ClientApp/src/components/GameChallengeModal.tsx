import { Badge, Divider, Group, Modal, ModalProps, SegmentedControl, Stack, Text, Title } from '@mantine/core'
import { useInputState } from '@mantine/hooks'
import { notifications, showNotification, updateNotification } from '@mantine/notifications'
import { mdiAccountCheckOutline, mdiCheck, mdiClose, mdiLoading, mdiRobotOutline } from '@mdi/js'
import { Icon } from '@mdi/react'
import React, { FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AgentRunPanel } from '@Components/AgentRunPanel'
import { ChallengeModal } from '@Components/ChallengeModal'
import { Markdown } from '@Components/MarkdownRenderer'
import { encryptApiData } from '@Utils/Crypto'
import { showErrorMsg } from '@Utils/Shared'
import { ChallengeCategoryItemProps } from '@Utils/Shared'
import { useConfig } from '@Hooks/useConfig'
import { useSyncOnChange } from '@Hooks/useSyncOnChange'
import api, { AnswerResult, ChallengeInfo, ChallengeType, SubmissionType } from '@Api'

interface GameChallengeModalProps extends ModalProps {
  gameId: number
  gameTitle: string
  gameEnded: boolean
  practiceMode?: boolean
  cateData: ChallengeCategoryItemProps
  title: string
  score: number
  challengeId: number
  status?: SubmissionType
  agentChallenge?: ChallengeInfo
  agentSolved?: boolean
  onAgentSolved?: () => void
}

export const GameChallengeModal: FC<GameChallengeModalProps> = (props) => {
  const {
    gameId,
    gameTitle,
    gameEnded,
    practiceMode,
    challengeId,
    cateData,
    status,
    title,
    score,
    agentChallenge,
    agentSolved: agentSolvedProp,
    onAgentSolved,
    ...modalProps
  } = props

  const [mode, setMode] = useState<'manual' | 'agent'>('manual')
  const [localAgentSolved, setLocalAgentSolved] = useState(false)

  useEffect(() => {
    setMode('manual')
    setLocalAgentSolved(false)
  }, [challengeId])

  const { data: challenge, mutate } = api.game.useGameGetChallenge(gameId, challengeId, {
    refreshInterval: 120 * 1000,
  })

  const { config } = useConfig()
  const { t } = useTranslation()

  const wrongFlagHints = t('challenge.content.wrong_flag_hints', {
    returnObjects: true,
  }) as string[]

  const isDynamic =
    challenge?.type === ChallengeType.StaticContainer || challenge?.type === ChallengeType.DynamicContainer

  const [disabled, setDisabled] = useState(false)
  const [submitId, setSubmitId] = useState(0)
  const [flag, setFlag] = useInputState('')
  const [solvedChallengeId, setSolvedChallengeId] = useState<number | null>(null)

  const isLimitReached = (challenge?.limit && (challenge.attempts ?? 0) >= challenge.limit) || false

  const onCreate = async () => {
    if (!challengeId || disabled) return
    setDisabled(true)

    try {
      const res = await api.game.gameCreateContainer(gameId, challengeId)
      mutate({
        ...challenge,
        context: {
          ...challenge?.context,
          closeTime: res.data.expectStopAt,
          instanceEntry: res.data.entry,
        },
      })
      showNotification({
        color: 'teal',
        title: t('challenge.notification.instance.created.title'),
        message: t('challenge.notification.instance.created.message'),
        icon: <Icon path={mdiCheck} size={1} />,
      })
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setDisabled(false)
    }
  }

  const requestDestroy = async () => {
    try {
      await mutate()

      if (!challenge?.context?.instanceEntry) return

      await api.game.gameDeleteContainer(gameId, challengeId)
      mutate({
        ...challenge,
        context: {
          ...challenge?.context,
          closeTime: null,
          instanceEntry: null,
        },
      })
      showNotification({
        color: 'teal',
        title: t('challenge.notification.instance.destroyed.title'),
        message: t('challenge.notification.instance.destroyed.message'),
        icon: <Icon path={mdiCheck} size={1} />,
      })
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  const checkDataFlag = async (id: number, data: string) => {
    if (data === AnswerResult.Accepted) {
      setSolvedChallengeId(challengeId)
      updateNotification({
        id: 'flag-submitted',
        color: 'teal',
        title: t('challenge.notification.flag.accepted.title'),
        message: gameEnded
          ? t('challenge.notification.flag.accepted.ended')
          : t('challenge.notification.flag.accepted.message'),
        icon: <Icon path={mdiCheck} size={1} />,
        autoClose: 8000,
        loading: false,
      })
      if (isDynamic && challenge.context?.instanceEntry) await requestDestroy()
      props.onClose()
    } else if (data === AnswerResult.WrongAnswer) {
      updateNotification({
        id: 'flag-submitted',
        color: 'red',
        title: t('challenge.notification.flag.wrong'),
        message: wrongFlagHints[Math.floor(Math.random() * wrongFlagHints.length)],
        icon: <Icon path={mdiClose} size={1} />,
        autoClose: 8000,
        loading: false,
      })
    } else {
      updateNotification({
        id: 'flag-submitted',
        color: 'yellow',
        title: t('challenge.notification.flag.unknown.title'),
        message: t('challenge.notification.flag.unknown.message', {
          id,
        }),
        icon: <Icon path={mdiLoading} size={1} />,
        autoClose: false,
        withCloseButton: true,
      })
    }
  }

  const onDestroy = async () => {
    if (!challengeId || disabled) return
    setDisabled(true)

    await requestDestroy()

    setDisabled(false)
  }

  const onExtend = async () => {
    if (!challengeId || disabled) return
    setDisabled(true)

    try {
      const res = await api.game.gameExtendContainerLifetime(gameId, challengeId)
      mutate({
        ...challenge,
        context: {
          ...challenge?.context,
          closeTime: res.data.expectStopAt,
        },
      })
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setDisabled(false)
    }
  }

  const onSubmit = async () => {
    if (!challengeId || !flag) {
      showNotification({
        color: 'red',
        message: t('challenge.notification.flag.empty'),
        icon: <Icon path={mdiClose} size={1} />,
      })
      return
    }

    setDisabled(true)

    try {
      const res = await api.game.gameSubmit(gameId, challengeId, {
        flag: await encryptApiData(t, flag, config.apiPublicKey),
      })
      setSubmitId(res.data)
      notifications.clean()
      showNotification({
        id: 'flag-submitted',
        color: 'orange',
        title: t('challenge.notification.flag.submitted.title'),
        message: t('challenge.notification.flag.submitted.message'),
        loading: true,
        autoClose: false,
      })

      const nxt = (challenge?.attempts ?? 0) + 1
      const attempts = challenge?.limit && challenge.limit > 0 ? Math.min(nxt, challenge.limit) : nxt

      mutate({
        attempts,
        ...challenge,
      })
      return
    } catch (e) {
      showErrorMsg(e, t)
      setDisabled(false)
      return
    }
  }

  useEffect(() => {
    if (!submitId) return

    const polling = setInterval(async () => {
      try {
        const res = await api.game.gameStatus(gameId, challengeId, submitId)
        if (res.data !== AnswerResult.FlagSubmitted) {
          setDisabled(false)
          setFlag('')
          checkDataFlag(submitId, res.data)
          clearInterval(polling)
        }
      } catch (err) {
        setDisabled(false)
        setFlag('')
        showErrorMsg(err, t)
        clearInterval(polling)
      }
    }, 500)

    return () => clearInterval(polling)
  }, [submitId])

  useSyncOnChange([status, challengeId, challenge], () => {
    if (challengeId !== solvedChallengeId) return

    if (status !== SubmissionType.Unaccepted && status !== undefined) {
      // status has been updated, reset solved challenge id
      setSolvedChallengeId(null)
    }
  })

  const manualSolved = (status !== SubmissionType.Unaccepted && status !== undefined) || solvedChallengeId === challengeId
  const isAgentSolved = Boolean(agentSolvedProp || localAgentSolved)
  const effectiveAgentChallengeId = agentChallenge?.id ?? (challenge?.isAgentOnly ? challengeId : undefined)
  const showAgentView = Boolean(challenge?.isAgentOnly || (agentChallenge && mode === 'agent'))

  const modeSwitcher = agentChallenge ? (
    <Group justify="space-between" align="center" wrap="wrap" gap="xs">
      <SegmentedControl
        size="xs"
        value={mode}
        onChange={(v) => setMode(v as 'manual' | 'agent')}
        data={[
          { label: '手工模式 (Manual)', value: 'manual' },
          { label: 'Agent 模式 (AI)', value: 'agent' },
        ]}
      />
      <Group gap={6}>
        <Badge
          size="sm"
          color={manualSolved ? 'teal' : 'gray'}
          variant={manualSolved ? 'filled' : 'light'}
          leftSection={<Icon path={mdiAccountCheckOutline} size={0.65} />}
        >
          {manualSolved ? '手工已解出' : '手工未解出'}
        </Badge>
        <Badge
          size="sm"
          color={isAgentSolved ? 'violet' : 'gray'}
          variant={isAgentSolved ? 'filled' : 'light'}
          leftSection={<Icon path={mdiRobotOutline} size={0.65} />}
        >
          {isAgentSolved ? 'AI 已解出' : 'AI 未解出'}
        </Badge>
      </Group>
    </Group>
  ) : null

  if (showAgentView && effectiveAgentChallengeId) {
    return (
      <Modal
        {...modalProps}
        size="xl"
        title={
          <Group gap="xs">
            <Icon path={mdiRobotOutline} size={1} />
            <Title order={4}>{challenge?.title || title}</Title>
            <Badge color="violet" variant="light">
              AGENT 模式
            </Badge>
            <Badge color="teal" variant="light">
              {agentChallenge?.score ?? challenge?.score ?? score} pts
            </Badge>
          </Group>
        }
      >
        <Stack gap="sm">
          {modeSwitcher}
          {modeSwitcher && <Divider />}
          {challenge?.content && <Markdown source={challenge.content} />}
          {challenge?.context?.url && (
            <Text size="xs" c="dimmed">
              附件将在 Agent 运行时自动只读挂载至沙箱 /attachments 目录。
            </Text>
          )}
          <Divider />
          <AgentRunPanel
            gameId={gameId}
            challengeId={effectiveAgentChallengeId}
            onSolved={() => {
              setLocalAgentSolved(true)
              onAgentSolved?.()
            }}
          />
        </Stack>
      </Modal>
    )
  }

  return (
    <ChallengeModal
      {...modalProps}
      gameTitle={gameTitle}
      challenge={challenge ?? { title, score }}
      cateData={cateData}
      solved={manualSolved}
      headerExtra={modeSwitcher}
      flag={flag}
      setFlag={setFlag}
      onCreate={onCreate}
      onDestroy={onDestroy}
      onSubmitFlag={onSubmit}
      disabled={disabled || isLimitReached}
      onExtend={onExtend}
      gameEnded={gameEnded}
      practiceMode={practiceMode}
    />
  )
}
