import {
  ActionIcon,
  Accordion,
  Badge,
  Button,
  Card,
  Code,
  Divider,
  FileButton,
  Group,
  Stack,
  Switch,
  Table,
  Text,
  Textarea,
  Title,
  Tooltip,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiCheck,
  mdiContentSaveOutline,
  mdiDeleteOutline,
  mdiRestore,
  mdiRobotOutline,
  mdiUpload,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams } from 'react-router'
import { WithGameTab } from '@Components/WithGameTab'
import { WithNavBar } from '@Components/WithNavbar'
import { WithRole } from '@Components/WithRole'
import { agentApi, TeamAgentConfigModel, TeamAgentToolModel } from '@Utils/AgentApi'
import { showErrorMsg } from '@Utils/Shared'
import { Role } from '@Api'

const GameAgentConfigPage: FC = () => {
  const { id } = useParams()
  const gameId = parseInt(id ?? '-1')
  const { t } = useTranslation()

  const [config, setConfig] = useState<TeamAgentConfigModel | null>(null)
  const [prompt, setPrompt] = useState('')
  const [tools, setTools] = useState<TeamAgentToolModel[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)

  const loadAll = async () => {
    if (gameId <= 0) return
    try {
      const [cfg, toolList] = await Promise.all([
        agentApi.getConfig(gameId),
        agentApi.listTools(gameId),
      ])
      setConfig(cfg)
      setPrompt(cfg.systemPrompt || cfg.defaultSystemPrompt)
      setTools(toolList)
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  useEffect(() => {
    loadAll()
  }, [gameId])

  const handleSavePrompt = async () => {
    setSaving(true)
    try {
      const updated = await agentApi.updateConfig(gameId, prompt)
      setConfig(updated)
      showNotification({
        color: 'teal',
        message: '队伍全局 System Prompt 已保存',
        icon: <Icon path={mdiCheck} size={1} />,
      })
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setSaving(false)
    }
  }

  const handleUploadWasm = async (file: File | null) => {
    if (!file) return
    setUploading(true)
    try {
      const created = await agentApi.uploadTool(gameId, file)
      setTools((prev) => {
        const filtered = prev.filter((item) => item.id !== created.id)
        return [created, ...filtered]
      })
      showNotification({
        color: 'teal',
        title: 'WASM 工具已注册',
        message: `工具 "${created.name}" 校验通过并已启用。`,
        icon: <Icon path={mdiCheck} size={1} />,
      })
    } catch (e) {
      showErrorMsg(e, t)
    } finally {
      setUploading(false)
    }
  }

  const handleToggleTool = async (tool: TeamAgentToolModel) => {
    try {
      const updated = await agentApi.toggleTool(gameId, tool.id, !tool.isEnabled)
      setTools((prev) => prev.map((x) => (x.id === tool.id ? updated : x)))
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  const handleDeleteTool = async (tool: TeamAgentToolModel) => {
    try {
      await agentApi.deleteTool(gameId, tool.id)
      setTools((prev) => prev.filter((x) => x.id !== tool.id))
      showNotification({
        color: 'teal',
        message: `已删除工具 "${tool.name}"`,
        icon: <Icon path={mdiCheck} size={1} />,
      })
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  return (
    <WithNavBar width="90%">
      <WithRole requiredRole={Role.User}>
        <WithGameTab>
          <Stack gap="md" pb="2rem">
            <Card withBorder shadow="sm" p="md">
              <Group justify="space-between" mb="xs">
                <Group gap="xs">
                  <Icon path={mdiRobotOutline} size={1.2} />
                  <Title order={3}>队伍全局 Agent 配置</Title>
                </Group>
                {config && (
                  <Group gap="xs">
                    <Badge variant="light" color="blue">
                      Model: {config.model}
                    </Badge>
                    <Badge variant="light" color="teal">
                      Max Turns: {config.maxTurns}
                    </Badge>
                    <Badge variant="light" color="violet">
                      Timeout: {config.runTimeoutSeconds}s
                    </Badge>
                    <Badge variant="light" color="orange">
                      每题上限: {config.maxRunsPerChallenge === 0 ? '不限' : `${config.maxRunsPerChallenge} 次`}
                    </Badge>
                  </Group>
                )}
              </Group>
              <Text size="sm" c="dimmed" mb="sm">
                全队共享同一套全局 System Prompt 和 WASM 工具集，作用于本场比赛所有开启 Agent 模式的题目。
              </Text>
              <Textarea
                label="全局 System Prompt"
                minRows={6}
                autosize
                maxRows={14}
                value={prompt}
                onChange={(e) => setPrompt(e.currentTarget.value)}
                placeholder="输入指导 Agent 自主做题的系统提示词..."
              />
              <Group justify="flex-end" mt="sm">
                <Button
                  variant="subtle"
                  leftSection={<Icon path={mdiRestore} size={0.9} />}
                  onClick={() => config && setPrompt(config.defaultSystemPrompt)}
                >
                  恢复默认提示词
                </Button>
                <Button
                  leftSection={<Icon path={mdiContentSaveOutline} size={0.9} />}
                  loading={saving}
                  onClick={handleSavePrompt}
                >
                  保存配置
                </Button>
              </Group>
            </Card>

            <Card withBorder shadow="sm" p="md">
              <Group justify="space-between" mb="sm">
                <Stack gap={2}>
                  <Title order={4}>自定义 WASM 工具集</Title>
                  <Text size="xs" c="dimmed">
                    默认已内置 challenge_control（查看题目/启停容器/附件）与 submit_flag（提交 Flag）。上传 .wasm 文件可扩展自定义工具。
                  </Text>
                </Stack>
                <FileButton onChange={handleUploadWasm} accept=".wasm,application/wasm">
                  {(props) => (
                    <Button
                      {...props}
                      loading={uploading}
                      leftSection={<Icon path={mdiUpload} size={0.9} />}
                    >
                      上传 WASM 工具
                    </Button>
                  )}
                </FileButton>
              </Group>

              <Divider mb="sm" />

              {tools.length === 0 ? (
                <Text size="sm" c="dimmed" ta="center" py="lg">
                  暂未上传自定义 WASM 工具，点击右上角上传符合协议的 .wasm 文件。
                </Text>
              ) : (
                <Table striped highlightOnHover>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>启用</Table.Th>
                      <Table.Th>工具名</Table.Th>
                      <Table.Th>描述</Table.Th>
                      <Table.Th>文件名 / 大小</Table.Th>
                      <Table.Th>操作</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {tools.map((tool) => (
                      <Table.Tr key={tool.id}>
                        <Table.Td>
                          <Switch
                            checked={tool.isEnabled}
                            onChange={() => handleToggleTool(tool)}
                          />
                        </Table.Td>
                        <Table.Td>
                          <Code fw={600}>{tool.name}</Code>
                        </Table.Td>
                        <Table.Td>
                          <Text size="sm">{tool.description}</Text>
                        </Table.Td>
                        <Table.Td>
                          <Text size="xs" ff="monospace">
                            {tool.fileName} ({(tool.fileSize / 1024).toFixed(1)} KB)
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          <Tooltip label="删除工具">
                            <ActionIcon color="red" variant="subtle" onClick={() => handleDeleteTool(tool)}>
                              <Icon path={mdiDeleteOutline} size={0.9} />
                            </ActionIcon>
                          </Tooltip>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}

              <Accordion mt="md" variant="contained">
                <Accordion.Item value="abi">
                  <Accordion.Control>WASM 工具开发协议说明（wasm32-wasip1）</Accordion.Control>
                  <Accordion.Panel>
                    <Stack gap="xs">
                      <Text size="xs">
                        1. 导出函数：<Code>alloc(len: i32) -&gt; i32</Code>、<Code>describe() -&gt; i64</Code>（返回打包后的{' '}
                        <Code>(ptr &lt;&lt; 32) | len</Code>，指向 <Code>{`{"name","description","parameters"}`}</Code> JSON）、
                        <Code>invoke(ptr: i32, len: i32) -&gt; i64</Code>。
                      </Text>
                      <Text size="xs">
                        2. 只读附件目录：题目附件自动挂载在 WASI 只读路径 <Code>/attachments/</Code>。
                      </Text>
                      <Text size="xs">
                        3. 受控网络宿主函数（仅白名单放行当前题目动态容器）：
                        <Code>env.host_http_request(ptr, len) -&gt; i64</Code>、
                        <Code>env.host_tcp_exchange(ptr, len) -&gt; i64</Code>。
                      </Text>
                    </Stack>
                  </Accordion.Panel>
                </Accordion.Item>
              </Accordion>
            </Card>
          </Stack>
        </WithGameTab>
      </WithRole>
    </WithNavBar>
  )
}

export default GameAgentConfigPage
