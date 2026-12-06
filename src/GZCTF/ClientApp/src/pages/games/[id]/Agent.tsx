import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Code,
  Divider,
  FileButton,
  Grid,
  Group,
  Modal,
  Paper,
  Progress,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  Textarea,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core'
import { showNotification } from '@mantine/notifications'
import {
  mdiCheck,
  mdiCodeJson,
  mdiContentSaveOutline,
  mdiCpu64Bit,
  mdiDeleteOutline,
  mdiDownload,
  mdiFileCodeOutline,
  mdiLayersOutline,
  mdiPackageVariantClosed,
  mdiPuzzleOutline,
  mdiRestore,
  mdiRobotOutline,
  mdiShieldCheckOutline,
  mdiSync,
  mdiTimerOutline,
  mdiUpload,
  mdiWrenchOutline,
} from '@mdi/js'
import { Icon } from '@mdi/react'
import { FC, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams } from 'react-router'
import { WithGameTab } from '@Components/WithGameTab'
import { WithNavBar } from '@Components/WithNavbar'
import { WithRole } from '@Components/WithRole'
import { agentApi, TeamAgentConfigModel, TeamAgentToolModel } from '@Utils/AgentApi'
import { showErrorMsg } from '@Utils/Shared'
import { Role } from '@Api'

const STARTER_KIT_URL = '/downloads/gzctf-agent-tool-starter.zip'

const BUILTIN_TOOLS = [
  {
    name: 'challenge_control',
    desc: '获取题目描述、附件列表，并启停当前题目的沙箱隔离靶机容器',
  },
  {
    name: 'submit_flag',
    desc: '向裁判系统直接提交 Flag，通过后自动计入 AI 解出',
  },
]

const formatBytes = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

const formatSchemaJson = (raw: string) => {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw || '{}'
  }
}

const GameAgentConfigPage: FC = () => {
  const { id } = useParams()
  const gameId = parseInt(id ?? '-1')
  const { t } = useTranslation()

  const [config, setConfig] = useState<TeamAgentConfigModel | null>(null)
  const [prompt, setPrompt] = useState('')
  const [savedPrompt, setSavedPrompt] = useState('')
  const [tools, setTools] = useState<TeamAgentToolModel[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [schemaTool, setSchemaTool] = useState<TeamAgentToolModel | null>(null)

  const loadAll = async () => {
    if (gameId <= 0) return
    try {
      const [cfg, toolList] = await Promise.all([
        agentApi.getConfig(gameId),
        agentApi.listTools(gameId),
      ])
      setConfig(cfg)
      const initialPrompt = cfg.systemPrompt || cfg.defaultSystemPrompt
      setPrompt(initialPrompt)
      setSavedPrompt(initialPrompt)
      setTools(toolList)
    } catch (e) {
      showErrorMsg(e, t)
    }
  }

  useEffect(() => {
    loadAll()
  }, [gameId])

  const isDirty = prompt !== savedPrompt
  const enabledToolCount = useMemo(() => tools.filter((x) => x.isEnabled).length, [tools])
  const toolQuotaPercent = useMemo(() => {
    if (!config || config.maxWasmToolsPerTeam <= 0) return 0
    return Math.min(100, Math.round((tools.length / config.maxWasmToolsPerTeam) * 100))
  }, [config, tools.length])

  const handleSavePrompt = async () => {
    setSaving(true)
    try {
      const updated = await agentApi.updateConfig(gameId, prompt)
      setConfig(updated)
      const nextPrompt = updated.systemPrompt || updated.defaultSystemPrompt
      setPrompt(nextPrompt)
      setSavedPrompt(nextPrompt)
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

  const isQuotaFull = Boolean(config && config.maxWasmToolsPerTeam > 0 && tools.length >= config.maxWasmToolsPerTeam)

  return (
    <WithNavBar width="90%">
      <WithRole requiredRole={Role.User}>
        <WithGameTab>
          <Stack gap="lg" pb="2.5rem">
            {/* Minimal Page Header */}
            <Group justify="space-between" align="flex-end" wrap="wrap" gap="sm">
              <Group gap="sm" align="center">
                <ThemeIcon size={40} radius="md" variant="light" color="violet">
                  <Icon path={mdiRobotOutline} size={1.15} />
                </ThemeIcon>
                <Stack gap={2}>
                  <Title order={3}>队伍 Agent 工作台</Title>
                  <Text size="sm" c="dimmed">
                    全队共享同一套全局 System Prompt 与 WASM 工具集，作用于本场比赛所有开启 Agent 模式的题目。
                  </Text>
                </Stack>
              </Group>

              {config && (
                <Badge
                  size="md"
                  radius="sm"
                  variant="dot"
                  color={config.enabled ? 'teal' : 'gray'}
                >
                  {config.enabled ? 'Agent 服务运行中' : 'Agent 模式未启用'}
                </Badge>
              )}
            </Group>

            {/* Main 2-Column Workspace */}
            <Grid align="flex-start">
              {/* Left Column: Prompt Studio & Toolbelt */}
              <Grid.Col span={{ base: 12, lg: 8 }}>
                <Stack gap="md">
                  {/* System Prompt Card */}
                  <Paper withBorder radius="md" p="lg">
                    <Group justify="space-between" align="center" mb="xs">
                      <Group gap="xs">
                        <Icon path={mdiFileCodeOutline} size={0.95} />
                        <Title order={4}>全局 System Prompt</Title>
                        {isDirty ? (
                          <Badge size="xs" variant="light" color="yellow">
                            未保存
                          </Badge>
                        ) : (
                          <Badge size="xs" variant="light" color="teal">
                            已同步
                          </Badge>
                        )}
                      </Group>
                      <Text size="xs" c="dimmed" ff="monospace">
                        {prompt.length.toLocaleString()} chars
                      </Text>
                    </Group>

                    <Text size="xs" c="dimmed" mb="sm">
                      定义 Agent 的解题策略、思考风格与自定义工具调用偏好。建议明确指示在遇到附件或动态靶机时优先使用你的自定义 WASM 工具。
                    </Text>

                    <Textarea
                      minRows={8}
                      autosize
                      maxRows={18}
                      value={prompt}
                      onChange={(e) => setPrompt(e.currentTarget.value)}
                      placeholder="输入指导 Agent 自主做题的系统提示词..."
                      styles={{
                        input: {
                          fontFamily: 'var(--mantine-font-family-monospace)',
                          fontSize: '0.84rem',
                          lineHeight: 1.55,
                        },
                      }}
                    />

                    <Group justify="space-between" align="center" mt="md" wrap="wrap" gap="xs">
                      <Text size="xs" c="dimmed">
                        {config?.updatedAtUtc
                          ? `上次保存：${new Date(config.updatedAtUtc).toLocaleString()}`
                          : '当前使用平台默认提示词'}
                      </Text>
                      <Group gap="xs">
                        <Button
                          size="xs"
                          variant="subtle"
                          color="gray"
                          leftSection={<Icon path={mdiRestore} size={0.8} />}
                          onClick={() => config && setPrompt(config.defaultSystemPrompt)}
                        >
                          恢复默认
                        </Button>
                        <Button
                          size="xs"
                          leftSection={<Icon path={mdiContentSaveOutline} size={0.8} />}
                          loading={saving}
                          disabled={!isDirty}
                          onClick={handleSavePrompt}
                        >
                          保存提示词
                        </Button>
                      </Group>
                    </Group>
                  </Paper>

                  {/* Toolbelt Card */}
                  <Paper withBorder radius="md" p="lg">
                    <Group justify="space-between" align="center" mb="md" wrap="wrap" gap="sm">
                      <Group gap="xs">
                        <Icon path={mdiWrenchOutline} size={0.95} />
                        <Title order={4}>工具集 (Toolbelt)</Title>
                        <Badge size="sm" variant="light" color="gray">
                          已启用 {enabledToolCount} / {tools.length} 自定义
                        </Badge>
                      </Group>

                      <Group gap="xs">
                        <Button
                          component="a"
                          href={STARTER_KIT_URL}
                          download="gzctf-agent-tool-starter.zip"
                          size="xs"
                          variant="default"
                          leftSection={<Icon path={mdiDownload} size={0.8} />}
                        >
                          下载开发样例包
                        </Button>
                        <FileButton onChange={handleUploadWasm} accept=".wasm,application/wasm">
                          {(props) => (
                            <Button
                              {...props}
                              size="xs"
                              loading={uploading}
                              disabled={isQuotaFull}
                              leftSection={<Icon path={mdiUpload} size={0.8} />}
                            >
                              上传 .wasm 工具
                            </Button>
                          )}
                        </FileButton>
                      </Group>
                    </Group>

                    {/* Built-in Tools Strip */}
                    <Stack gap="xs" mb="md">
                      <Text size="xs" fw={600} c="dimmed" tt="uppercase">
                        平台内置工具（每次运行自动注入）
                      </Text>
                      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
                        {BUILTIN_TOOLS.map((item) => (
                          <Paper key={item.name} withBorder radius="sm" p="xs">
                            <Group justify="space-between" mb={4} wrap="nowrap">
                              <Code fw={600}>{item.name}</Code>
                              <Badge size="xs" variant="outline" color="teal">
                                内置
                              </Badge>
                            </Group>
                            <Text size="xs" c="dimmed" lh={1.4}>
                              {item.desc}
                            </Text>
                          </Paper>
                        ))}
                      </SimpleGrid>
                    </Stack>

                    <Divider mb="md" />

                    {/* Custom WASM Tools List */}
                    <Stack gap="xs">
                      <Text size="xs" fw={600} c="dimmed" tt="uppercase">
                        队伍自定义 WASM 工具
                      </Text>

                      {tools.length === 0 ? (
                        <Paper
                          radius="md"
                          p="xl"
                          style={{
                            border: '1px dashed var(--mantine-color-default-border)',
                            textAlign: 'center',
                          }}
                        >
                          <Stack align="center" gap="xs">
                            <ThemeIcon size={40} radius="xl" variant="light" color="gray">
                              <Icon path={mdiPuzzleOutline} size={1.1} />
                            </ThemeIcon>
                            <Text size="sm" fw={500}>
                              暂未上传自定义 WASM 工具
                            </Text>
                            <Text size="xs" c="dimmed" maw={420}>
                              可先下载右侧的「中英双语工具开发样例包」，内含现成可上传的示例 `.wasm` 与完整源码模板。
                            </Text>
                          </Stack>
                        </Paper>
                      ) : (
                        <Stack gap="xs">
                          {tools.map((tool) => (
                            <Paper
                              key={tool.id}
                              withBorder
                              radius="sm"
                              p="sm"
                              style={{ opacity: tool.isEnabled ? 1 : 0.65 }}
                            >
                              <Group justify="space-between" align="flex-start" wrap="nowrap" gap="md">
                                <Group align="flex-start" gap="sm" wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                                  <Box pt={2}>
                                    <Switch
                                      size="sm"
                                      checked={tool.isEnabled}
                                      onChange={() => handleToggleTool(tool)}
                                      aria-label={`切换工具 ${tool.name}`}
                                    />
                                  </Box>
                                  <Stack gap={4} style={{ minWidth: 0, flex: 1 }}>
                                    <Group gap="xs" wrap="wrap">
                                      <Code fw={600}>{tool.name}</Code>
                                      <Badge size="xs" variant="light" color="gray" ff="monospace">
                                        {tool.fileName} · {formatBytes(tool.fileSize)}
                                      </Badge>
                                    </Group>
                                    <Text size="xs" c="dimmed" lh={1.45}>
                                      {tool.description}
                                    </Text>
                                  </Stack>
                                </Group>

                                <Group gap={4} wrap="nowrap">
                                  <Tooltip label="查看工具参数 Schema">
                                    <ActionIcon
                                      variant="subtle"
                                      color="blue"
                                      onClick={() => setSchemaTool(tool)}
                                    >
                                      <Icon path={mdiCodeJson} size={0.85} />
                                    </ActionIcon>
                                  </Tooltip>
                                  <Tooltip label="删除工具">
                                    <ActionIcon
                                      variant="subtle"
                                      color="red"
                                      onClick={() => handleDeleteTool(tool)}
                                    >
                                      <Icon path={mdiDeleteOutline} size={0.85} />
                                    </ActionIcon>
                                  </Tooltip>
                                </Group>
                              </Group>
                            </Paper>
                          ))}
                        </Stack>
                      )}
                    </Stack>
                  </Paper>
                </Stack>
              </Grid.Col>

              {/* Right Column: Runtime Policy Specs & Starter Kit */}
              <Grid.Col span={{ base: 12, lg: 4 }}>
                <Stack gap="md">
                  {/* Runtime Environment & Quotas Card */}
                  <Paper withBorder radius="md" p="lg">
                    <Group gap="xs" mb="md">
                      <Icon path={mdiShieldCheckOutline} size={0.95} />
                      <Title order={4}>运行环境与配额</Title>
                    </Group>

                    {config ? (
                      <Stack gap="md">
                        <SimpleGrid cols={2} spacing="xs">
                          <Paper withBorder radius="sm" p="sm">
                            <Group gap={6} mb={4}>
                              <Icon path={mdiCpu64Bit} size={0.75} />
                              <Text size="xs" c="dimmed">
                                推理模型
                              </Text>
                            </Group>
                            <Text size="sm" fw={600} ff="monospace" truncate>
                              {config.model}
                            </Text>
                          </Paper>

                          <Paper withBorder radius="sm" p="sm">
                            <Group gap={6} mb={4}>
                              <Icon path={mdiSync} size={0.75} />
                              <Text size="xs" c="dimmed">
                                最大轮次
                              </Text>
                            </Group>
                            <Text size="sm" fw={600}>
                              {config.maxTurns} 轮 / 次
                            </Text>
                          </Paper>

                          <Paper withBorder radius="sm" p="sm">
                            <Group gap={6} mb={4}>
                              <Icon path={mdiTimerOutline} size={0.75} />
                              <Text size="xs" c="dimmed">
                                运行超时
                              </Text>
                            </Group>
                            <Text size="sm" fw={600}>
                              {config.runTimeoutSeconds} 秒
                            </Text>
                          </Paper>

                          <Paper withBorder radius="sm" p="sm">
                            <Group gap={6} mb={4}>
                              <Icon path={mdiLayersOutline} size={0.75} />
                              <Text size="xs" c="dimmed">
                                每题上限
                              </Text>
                            </Group>
                            <Text size="sm" fw={600}>
                              {config.maxRunsPerChallenge === 0
                                ? '不限次数'
                                : `${config.maxRunsPerChallenge} 次`}
                            </Text>
                          </Paper>
                        </SimpleGrid>

                        <Divider />

                        <Stack gap={8}>
                          <Group justify="space-between">
                            <Text size="xs" c="dimmed">
                              队伍并发上限
                            </Text>
                            <Text size="xs" fw={600}>
                              {config.maxConcurrentRunsPerTeam} 路并发
                            </Text>
                          </Group>

                          <Group justify="space-between">
                            <Text size="xs" c="dimmed">
                              单工具体积上限
                            </Text>
                            <Text size="xs" fw={600} ff="monospace">
                              {formatBytes(config.maxWasmFileSizeBytes)}
                            </Text>
                          </Group>

                          <Stack gap={4}>
                            <Group justify="space-between">
                              <Text size="xs" c="dimmed">
                                自定义工具配额
                              </Text>
                              <Text size="xs" fw={600} ff="monospace">
                                {tools.length} / {config.maxWasmToolsPerTeam}
                              </Text>
                            </Group>
                            <Progress
                              size="xs"
                              radius="xl"
                              value={toolQuotaPercent}
                              color={isQuotaFull ? 'orange' : 'violet'}
                            />
                          </Stack>

                          <Group justify="space-between">
                            <Text size="xs" c="dimmed">
                              WASM 沙箱边界
                            </Text>
                            <Text size="xs" fw={500}>
                              64 MB · 20s · 只读附件
                            </Text>
                          </Group>
                        </Stack>
                      </Stack>
                    ) : (
                      <Text size="xs" c="dimmed">
                        正在加载配置...
                      </Text>
                    )}
                  </Paper>

                  {/* WASM Tool Starter Kit Download Card */}
                  <Paper withBorder radius="md" p="lg">
                    <Group justify="space-between" align="center" mb="xs">
                      <Group gap="xs">
                        <Icon path={mdiPackageVariantClosed} size={0.95} />
                        <Title order={4}>工具开发样例包</Title>
                      </Group>
                      <Badge size="xs" variant="light" color="violet">
                        中文 / EN
                      </Badge>
                    </Group>

                    <Text size="xs" c="dimmed" lh={1.55} mb="sm">
                      无需零散查阅协议文档，直接下载完整开发套件，包含中英双语说明、可编译源码与预编译示例工具：
                    </Text>

                    <Stack gap={6} mb="md">
                      <Text size="xs">
                        • <Code>README.zh-CN.md</Code> &amp; <Code>README.en.md</Code>：完整 ABI 与沙箱指南
                      </Text>
                      <Text size="xs">
                        • <Code>attachment_inspector</Code>：只读 <Code>/attachments</Code> 附件解析示例
                      </Text>
                      <Text size="xs">
                        • <Code>target_http_tcp</Code>：靶机 HTTP / TCP 白名单直通交互示例
                      </Text>
                      <Text size="xs">
                        • <Code>build.sh</Code> &amp; <Code>prebuilt/*.wasm</Code>：一键编译与开箱即用产物
                      </Text>
                    </Stack>

                    <Button
                      component="a"
                      href={STARTER_KIT_URL}
                      download="gzctf-agent-tool-starter.zip"
                      fullWidth
                      variant="light"
                      color="violet"
                      leftSection={<Icon path={mdiDownload} size={0.9} />}
                    >
                      下载样例包 (.zip)
                    </Button>
                  </Paper>
                </Stack>
              </Grid.Col>
            </Grid>
          </Stack>

          {/* Tool Parameter Schema Modal */}
          <Modal
            opened={Boolean(schemaTool)}
            onClose={() => setSchemaTool(null)}
            title={
              schemaTool ? (
                <Group gap="xs">
                  <Icon path={mdiCodeJson} size={0.9} />
                  <Text fw={600}>工具 Schema：{schemaTool.name}</Text>
                </Group>
              ) : null
            }
            size="lg"
          >
            {schemaTool && (
              <Stack gap="sm">
                <Text size="xs" c="dimmed">
                  {schemaTool.description}
                </Text>
                <Code block>{formatSchemaJson(schemaTool.parametersSchemaJson)}</Code>
              </Stack>
            )}
          </Modal>
        </WithGameTab>
      </WithRole>
    </WithNavBar>
  )
}

export default GameAgentConfigPage
