import { Group, SegmentedControl, Stack } from '@mantine/core'
import { FC, useState } from 'react'
import { useParams } from 'react-router'
import { ScoreboardTable } from '@Components/ScoreboardTable'
import { TeamRank } from '@Components/TeamRank'
import { WithGameTab } from '@Components/WithGameTab'
import { WithNavBar } from '@Components/WithNavbar'
import { ScoreTimeLine } from '@Components/charts/ScoreTimeLine'
import { MobileScoreboardTable } from '@Components/mobile/ScoreboardTable'
import { useIsMobile } from '@Utils/ThemeOverride'
import { useGameTeamInfo } from '@Hooks/useGame'

const Scoreboard: FC = () => {
  const { id } = useParams()
  const numId = parseInt(id ?? '-1')
  const { teamInfo, error } = useGameTeamInfo(numId)

  const [divisionId, setDivisionId] = useState<number | null>(null)
  const [boardMode, setBoardMode] = useState<'total' | 'agent'>('total')
  const isMobile = useIsMobile(1080)
  const isVertical = useIsMobile()
  const agentOnly = boardMode === 'agent'

  const modeSwitch = (
    <Group justify="flex-end">
      <SegmentedControl
        size="sm"
        value={boardMode}
        onChange={(v) => setBoardMode(v as 'total' | 'agent')}
        data={[
          { label: '总榜 (Total)', value: 'total' },
          { label: 'Agent 榜 (Agent Only)', value: 'agent' },
        ]}
      />
    </Group>
  )

  return (
    <WithNavBar width="90%" minWidth={0}>
      {isMobile ? (
        <Stack pt="md">
          {teamInfo && !error && <TeamRank />}
          {modeSwitch}
          {isVertical && !agentOnly ? (
            <MobileScoreboardTable divisionId={divisionId} setDivisionId={setDivisionId} />
          ) : (
            <ScoreboardTable divisionId={divisionId} setDivisionId={setDivisionId} agentOnly={agentOnly} />
          )}
        </Stack>
      ) : (
        <WithGameTab>
          <Stack pb="2rem">
            {modeSwitch}
            {!agentOnly && <ScoreTimeLine divisionId={divisionId} />}
            <ScoreboardTable divisionId={divisionId} setDivisionId={setDivisionId} agentOnly={agentOnly} />
          </Stack>
        </WithGameTab>
      )}
    </WithNavBar>
  )
}

export default Scoreboard
