import {
  Badge,
  Box,
  Card,
  Center,
  Code,
  Divider,
  Group,
  Stack,
  Text,
  Title,
  Tooltip,
  alpha,
  useMantineTheme,
  useMantineColorScheme,
} from '@mantine/core'
import { mdiFlag, mdiRobotOutline, mdiSnowflake } from '@mdi/js'
import { Icon } from '@mdi/react'
import cx from 'clsx'
import dayjs from 'dayjs'
import { FC, useMemo } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ScrollingText } from '@Components/ScrollingText'
import { useLanguage } from '@Utils/I18n'
import { BloodsTypes, PartialIconProps, useChallengeCategoryLabelMap } from '@Utils/Shared'
import { ChallengeInfo, SubmissionType } from '@Api'
import classes from '@Styles/ChallengeCard.module.css'
import misc from '@Styles/Misc.module.css'

interface ChallengeCardProps {
  challenge: ChallengeInfo
  solved?: boolean
  hasAgentMode?: boolean
  agentSolved?: boolean
  onClick?: () => void
  iconMap: Map<SubmissionType, PartialIconProps | undefined>
  colorMap: Map<SubmissionType, string | undefined>
  teamId?: number
  status?: SubmissionType
  frozen?: boolean
}

export const ChallengeCard: FC<ChallengeCardProps> = (props: ChallengeCardProps) => {
  const { challenge, solved, hasAgentMode, agentSolved, onClick, iconMap, teamId, colorMap, status, frozen } = props
  const challengeCategoryLabelMap = useChallengeCategoryLabelMap()
  const cateData = challengeCategoryLabelMap.get(challenge.category!)
  const theme = useMantineTheme()
  const { colorScheme } = useMantineColorScheme()
  const { locale } = useLanguage()
  const { t } = useTranslation()
  const solvedCount = challenge.solved ?? 0
  const frozenSolved = challenge.frozenSolved ?? 0
  const solvedDisplay = frozenSolved > 0 ? `${solvedCount} (+${frozenSolved})` : `${solvedCount}`
  const isFrozen = frozen ?? (status === SubmissionType.Late)
  const frozenAccent = theme.colors.blue[colorScheme === 'dark' ? 4 : 5]
  const frozenOverlay = alpha(frozenAccent, colorScheme === 'dark' ? 0.2 : 0.16)
  const frozenCardStyle = isFrozen
    ? {
      backgroundImage: `linear-gradient(135deg, ${frozenOverlay} 0%, transparent 65%)`,
    }
    : undefined
  const frozenBadgeStyle = isFrozen
    ? {
      backgroundColor: alpha(frozenAccent, colorScheme === 'dark' ? 0.55 : 0.25),
      color: colorScheme === 'dark' ? theme.colors.blue[0] : theme.colors.blue[9],
    }
    : undefined

  const isFaded = useMemo(() => {
    if (!challenge.deadline) return false

    return dayjs().isAfter(dayjs(challenge.deadline))
  }, [challenge.deadline])

  const allModesSolved = hasAgentMode ? Boolean(solved && agentSolved) : Boolean(solved)

  return (
    <Card
      onClick={onClick}
      shadow="sm"
      className={cx(misc.hoverCard, classes.root)}
      data-faded={allModesSolved || isFaded || undefined}
      data-frozen={isFrozen || undefined}
      style={frozenCardStyle}
      data-no-move
    >
      <Stack gap="xs" pos="relative" style={{ zIndex: 99 }}>
        <Group h="30px" wrap="nowrap" justify="space-between" gap={4}>
          <ScrollingText text={challenge.title || ''} size="lg" />
          {!hasAgentMode && challenge.isAgentOnly && (
            <Badge size="xs" color="violet" variant="filled" style={{ flexShrink: 0 }}>
              AGENT
            </Badge>
          )}
        </Group>
        <Divider size="sm" color={cateData?.color} />
        <Group wrap="nowrap" justify="space-between" align="center" gap={2}>
          <Text ta="center" fw="bold" fz="lg" ff="monospace">
            {challenge.score}&nbsp;pts
          </Text>
          <Stack gap="xs">
            <Title order={6} ta="center" mt={`calc(${theme.spacing.xs} / 2)`}>
              <Trans
                i18nKey={'challenge.content.solved'}
                values={{
                  solved: solvedDisplay,
                }}
              >
                _
                <Code fz="sm" fw="bolder" bg="transparent">
                  _
                </Code>
                _
              </Trans>
            </Title>
            <Group justify="center" gap="md" h={20} wrap="nowrap">
              {challenge.bloods &&
                challenge.bloods.map((blood, idx) => {
                  const iconProps = iconMap.get(BloodsTypes[idx])!
                  return (
                    <Tooltip.Floating
                      key={idx}
                      position="bottom"
                      multiline
                      label={
                        <Stack gap={0}>
                          <Text fw={500} size="sm">
                            {blood?.name}
                          </Text>
                          <Text fw={500} size="xs" c="dimmed">
                            {dayjs(blood?.submitTimeUtc).locale(locale).format('SLL LTS')}
                          </Text>
                        </Stack>
                      }
                    >
                      <div style={{ position: 'relative', height: 20 }}>
                        <div className={classes.blood}>
                          <Icon {...iconProps} />
                        </div>
                        <Box
                          className={classes.spike}
                          data-blood={teamId === blood?.id || undefined}
                          __vars={{
                            '--blood-color': colorMap.get(BloodsTypes[idx]),
                          }}
                        />
                      </div>
                    </Tooltip.Floating>
                  )
                })}
            </Group>
          </Stack>
        </Group>
      </Stack>
      {cateData && (
        <Icon
          size={4}
          path={cateData.icon}
          color={alpha(theme.colors[cateData?.color][7], 0.3)}
          className={classes.icon}
        />
      )}
      {solved && agentSolved && !isFrozen && (
        <Tooltip.Floating position="bottom" label="手工 + AI 双解出">
          <Center className={classes.flag}>
            <svg viewBox="0 0 24 24" className={classes.silverFlagIcon}>
              <defs>
                <linearGradient
                  id={`silver-flag-${challenge.id}`}
                  x1="-50%"
                  y1="0%"
                  x2="150%"
                  y2="100%"
                >
                  <stop offset="0%" stopColor="#94a3b8" />
                  <stop offset="25%" stopColor="#e2e8f0" />
                  <stop offset="45%" stopColor="#ffffff" />
                  <stop offset="60%" stopColor="#cbd5e1" />
                  <stop offset="80%" stopColor="#64748b" />
                  <stop offset="100%" stopColor="#f8fafc" />
                  <animateTransform
                    attributeName="gradientTransform"
                    type="translate"
                    from="-0.6 0"
                    to="0.6 0"
                    dur="2.4s"
                    repeatCount="indefinite"
                  />
                </linearGradient>
              </defs>
              <path d={mdiFlag} fill={`url(#silver-flag-${challenge.id})`} />
            </svg>
          </Center>
        </Tooltip.Floating>
      )}
      {solved && !agentSolved && !isFrozen && (
        <Tooltip.Floating position="bottom" label="手工已解出">
          <Center className={classes.flag}>
            <Icon size={1} path={mdiFlag} />
          </Center>
        </Tooltip.Floating>
      )}
      {!solved && agentSolved && !isFrozen && (
        <Tooltip.Floating position="bottom" label="AI 已解出">
          <Center
            className={classes.flag}
            style={{
              backgroundColor: alpha(theme.colors.violet[colorScheme === 'dark' ? 5 : 6], 0.85),
              color: theme.white,
            }}
          >
            <Icon size={0.95} path={mdiRobotOutline} />
          </Center>
        </Tooltip.Floating>
      )}
      {isFrozen && (
        <Tooltip.Floating
          position="bottom"
          multiline
          label={
            <Stack gap={0}>
              <Text fw={500} size="sm">
                {t('game.content.legend.late')}
              </Text>
              <Text fw={500} size="xs" c="dimmed">
                {t('game.content.legend.late_descr')}
              </Text>
            </Stack>
          }
        >
          <Center className={classes.flag} data-frozen style={frozenBadgeStyle}>
            <Icon size={1} path={mdiSnowflake} />
          </Center>
        </Tooltip.Floating>
      )}
    </Card>
  )
}
