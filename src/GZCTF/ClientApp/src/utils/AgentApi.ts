import { HubConnection, HubConnectionBuilder, LogLevel } from '@microsoft/signalr'
import axios from 'axios'
import { ScoreboardModel } from '@Api'

export interface TeamAgentConfigModel {
  systemPrompt: string
  defaultSystemPrompt: string
  model: string
  enabled: boolean
  maxRunsPerChallenge: number
  maxConcurrentRunsPerTeam: number
  maxTurns: number
  runTimeoutSeconds: number
  maxWasmToolsPerTeam: number
  maxWasmFileSizeBytes: number
  updatedAtUtc?: string | null
}

export interface TeamAgentToolModel {
  id: number
  name: string
  description: string
  parametersSchemaJson: string
  fileName: string
  fileSize: number
  isEnabled: boolean
  createdAtUtc: string
}

export interface AgentTraceEventModel {
  id: number
  agentRunId: string
  seq: number
  eventType: string
  content: string
  toolName?: string | null
  toolCallId?: string | null
  toolArgsJson?: string | null
  timestampUtc: string
}

export interface AgentRunSummaryModel {
  id: string
  challengeId: number
  status: string
  model: string
  turns: number
  promptTokens: number
  completionTokens: number
  errorMessage?: string | null
  createdAtUtc: string
  startedAtUtc?: string | null
  finishedAtUtc?: string | null
}

export interface AgentRunDetailModel extends AgentRunSummaryModel {
  events: AgentTraceEventModel[]
}

export interface AdminAgentRunSummaryModel extends AgentRunSummaryModel {
  challengeTitle: string
  participationId: number
  teamId: number
  teamName: string
  triggeredByUserName?: string | null
  eventCount: number
}

export interface AdminAgentRunDetailModel extends AdminAgentRunSummaryModel {
  systemPrompt: string
  tools: TeamAgentToolModel[]
  events: AgentTraceEventModel[]
}

export const agentApi = {
  getConfig: (gameId: number) =>
    axios.get<TeamAgentConfigModel>(`/api/game/${gameId}/agent/config`).then((r) => r.data),

  updateConfig: (gameId: number, systemPrompt: string) =>
    axios
      .put<TeamAgentConfigModel>(`/api/game/${gameId}/agent/config`, { systemPrompt })
      .then((r) => r.data),

  listTools: (gameId: number) =>
    axios.get<TeamAgentToolModel[]>(`/api/game/${gameId}/agent/tools`).then((r) => r.data),

  uploadTool: (gameId: number, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return axios
      .post<TeamAgentToolModel>(`/api/game/${gameId}/agent/tools`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      .then((r) => r.data)
  },

  toggleTool: (gameId: number, toolId: number, isEnabled: boolean) =>
    axios
      .patch<TeamAgentToolModel>(`/api/game/${gameId}/agent/tools/${toolId}`, { isEnabled })
      .then((r) => r.data),

  deleteTool: (gameId: number, toolId: number) =>
    axios.delete(`/api/game/${gameId}/agent/tools/${toolId}`),

  listChallengeRuns: (gameId: number, challengeId: number) =>
    axios
      .get<AgentRunSummaryModel[]>(`/api/game/${gameId}/agent/challenges/${challengeId}/runs`)
      .then((r) => r.data),

  startChallengeRun: (gameId: number, challengeId: number) =>
    axios
      .post<AgentRunSummaryModel>(`/api/game/${gameId}/agent/challenges/${challengeId}/runs`)
      .then((r) => r.data),

  getRunDetail: (gameId: number, runId: string) =>
    axios.get<AgentRunDetailModel>(`/api/game/${gameId}/agent/runs/${runId}`).then((r) => r.data),

  cancelRun: (gameId: number, runId: string) =>
    axios.post(`/api/game/${gameId}/agent/runs/${runId}/cancel`),

  getAgentScoreboard: (gameId: number) =>
    axios.get<ScoreboardModel>(`/api/game/${gameId}/scoreboard`, { params: { agentOnly: true } }).then((r) => r.data),

  adminListRuns: (gameId: number, params?: { status?: string; keyword?: string; count?: number; skip?: number }) =>
    axios.get<AdminAgentRunSummaryModel[]>(`/api/admin/games/${gameId}/agent/runs`, { params }).then((r) => r.data),

  adminGetRunDetail: (gameId: number, runId: string) =>
    axios.get<AdminAgentRunDetailModel>(`/api/admin/games/${gameId}/agent/runs/${runId}`).then((r) => r.data),

  adminCancelRun: (gameId: number, runId: string) =>
    axios.post(`/api/admin/games/${gameId}/agent/runs/${runId}/cancel`),
}

export function createAgentHubConnection(): HubConnection {
  return new HubConnectionBuilder()
    .withUrl('/hub/agent')
    .withAutomaticReconnect()
    .configureLogging(LogLevel.Warning)
    .build()
}
