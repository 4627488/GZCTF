using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;

namespace GZCTF.Models.Request.Agent;

public class TeamAgentConfigModel
{
    public string SystemPrompt { get; set; } = string.Empty;
    public string DefaultSystemPrompt { get; set; } = string.Empty;
    public string Model { get; set; } = string.Empty;
    public bool Enabled { get; set; }
    public int MaxRunsPerChallenge { get; set; }
    public int MaxConcurrentRunsPerTeam { get; set; }
    public int MaxTurns { get; set; }
    public int RunTimeoutSeconds { get; set; }
    public int MaxWasmToolsPerTeam { get; set; }
    public int MaxWasmFileSizeBytes { get; set; }
    public DateTimeOffset? UpdatedAtUtc { get; set; }
}

public class TeamAgentConfigUpdateModel
{
    [MaxLength(16384)]
    public string SystemPrompt { get; set; } = string.Empty;
}

public class TeamAgentToolModel
{
    public int Id { get; set; }
    public string Name { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    public string ParametersSchemaJson { get; set; } = "{}";
    public string FileName { get; set; } = string.Empty;
    public long FileSize { get; set; }
    public bool IsEnabled { get; set; }
    public DateTimeOffset CreatedAtUtc { get; set; }

    internal static TeamAgentToolModel FromEntity(TeamAgentTool tool) => new()
    {
        Id = tool.Id,
        Name = tool.Name,
        Description = tool.Description,
        ParametersSchemaJson = tool.ParametersSchemaJson,
        FileName = tool.FileName,
        FileSize = tool.FileSize,
        IsEnabled = tool.IsEnabled,
        CreatedAtUtc = tool.CreatedAtUtc
    };
}

public class TeamAgentToolToggleModel
{
    public bool IsEnabled { get; set; }
}

public class AgentTraceEventModel
{
    public long Id { get; set; }
    public Guid AgentRunId { get; set; }
    public int Seq { get; set; }
    public string EventType { get; set; } = string.Empty;
    public string Content { get; set; } = string.Empty;
    public string? ToolName { get; set; }
    public string? ToolCallId { get; set; }
    public string? ToolArgsJson { get; set; }
    public DateTimeOffset TimestampUtc { get; set; }

    internal static AgentTraceEventModel FromEntity(AgentTraceEvent e) => new()
    {
        Id = e.Id,
        AgentRunId = e.AgentRunId,
        Seq = e.Seq,
        EventType = e.EventType,
        Content = e.Content,
        ToolName = e.ToolName,
        ToolCallId = e.ToolCallId,
        ToolArgsJson = e.ToolArgsJson,
        TimestampUtc = e.TimestampUtc
    };
}

public class AgentRunSummaryModel
{
    public Guid Id { get; set; }
    public int ChallengeId { get; set; }
    public string Status { get; set; } = string.Empty;
    public string Model { get; set; } = string.Empty;
    public int Turns { get; set; }
    public int PromptTokens { get; set; }
    public int CompletionTokens { get; set; }
    public string? ErrorMessage { get; set; }
    public DateTimeOffset CreatedAtUtc { get; set; }
    public DateTimeOffset? StartedAtUtc { get; set; }
    public DateTimeOffset? FinishedAtUtc { get; set; }

    internal static AgentRunSummaryModel FromEntity(AgentRun run) => new()
    {
        Id = run.Id,
        ChallengeId = run.ChallengeId,
        Status = run.Status.ToString(),
        Model = run.Model,
        Turns = run.Turns,
        PromptTokens = run.PromptTokens,
        CompletionTokens = run.CompletionTokens,
        ErrorMessage = run.ErrorMessage,
        CreatedAtUtc = run.CreatedAtUtc,
        StartedAtUtc = run.StartedAtUtc,
        FinishedAtUtc = run.FinishedAtUtc
    };
}

public class AgentRunDetailModel : AgentRunSummaryModel
{
    public List<AgentTraceEventModel> Events { get; set; } = [];
}

public class AdminAgentRunSummaryModel : AgentRunSummaryModel
{
    public string ChallengeTitle { get; set; } = string.Empty;
    public int ParticipationId { get; set; }
    public int TeamId { get; set; }
    public string TeamName { get; set; } = string.Empty;
    public string? TriggeredByUserName { get; set; }
    public int EventCount { get; set; }
}

public class AdminAgentRunDetailModel : AdminAgentRunSummaryModel
{
    public string SystemPrompt { get; set; } = string.Empty;
    public List<TeamAgentToolModel> Tools { get; set; } = [];
    public List<AgentTraceEventModel> Events { get; set; } = [];
}

#region Internal Runner Contract DTOs

public class RunnerWasmDescribeResponse
{
    [JsonPropertyName("name")]
    public string Name { get; set; } = string.Empty;

    [JsonPropertyName("description")]
    public string Description { get; set; } = string.Empty;

    [JsonPropertyName("parameters")]
    public object? Parameters { get; set; }
}

public class RunnerToolSpec
{
    [JsonPropertyName("id")]
    public int Id { get; set; }

    [JsonPropertyName("name")]
    public string Name { get; set; } = string.Empty;

    [JsonPropertyName("description")]
    public string Description { get; set; } = string.Empty;

    [JsonPropertyName("parameters_schema_json")]
    public string ParametersSchemaJson { get; set; } = "{}";

    [JsonPropertyName("wasm_url")]
    public string WasmUrl { get; set; } = string.Empty;
}

public class RunnerStartRunRequest
{
    [JsonPropertyName("run_id")]
    public Guid RunId { get; set; }

    [JsonPropertyName("user_id")]
    public string? UserId { get; set; }

    [JsonPropertyName("callback_base_url")]
    public string CallbackBaseUrl { get; set; } = string.Empty;

    [JsonPropertyName("llm_base_url")]
    public string LlmBaseUrl { get; set; } = string.Empty;

    [JsonPropertyName("llm_api_key")]
    public string LlmApiKey { get; set; } = string.Empty;

    [JsonPropertyName("llm_model")]
    public string LlmModel { get; set; } = string.Empty;

    [JsonPropertyName("llm_reasoning_effort")]
    public string? LlmReasoningEffort { get; set; }

    [JsonPropertyName("system_prompt")]
    public string SystemPrompt { get; set; } = string.Empty;

    [JsonPropertyName("max_turns")]
    public int MaxTurns { get; set; }

    [JsonPropertyName("timeout_seconds")]
    public int TimeoutSeconds { get; set; }

    [JsonPropertyName("max_total_tokens")]
    public int MaxTotalTokens { get; set; }

    [JsonPropertyName("wasm_fuel_millions")]
    public int WasmFuelMillions { get; set; }

    [JsonPropertyName("allowed_origins")]
    public List<string> AllowedOrigins { get; set; } = [];

    [JsonPropertyName("has_attachment")]
    public bool HasAttachment { get; set; }

    [JsonPropertyName("attachment_file_name")]
    public string? AttachmentFileName { get; set; }

    [JsonPropertyName("attachment_url")]
    public string? AttachmentUrl { get; set; }

    [JsonPropertyName("tools")]
    public List<RunnerToolSpec> Tools { get; set; } = [];
}

public class RunnerTraceCallbackRequest
{
    [JsonPropertyName("seq")]
    public int Seq { get; set; }

    [JsonPropertyName("event_type")]
    public string EventType { get; set; } = string.Empty;

    [JsonPropertyName("content")]
    public string Content { get; set; } = string.Empty;

    [JsonPropertyName("tool_name")]
    public string? ToolName { get; set; }

    [JsonPropertyName("tool_call_id")]
    public string? ToolCallId { get; set; }

    [JsonPropertyName("tool_args_json")]
    public string? ToolArgsJson { get; set; }

    [JsonPropertyName("persist")]
    public bool Persist { get; set; } = true;
}

public class RunnerStatusCallbackRequest
{
    [JsonPropertyName("status")]
    public string Status { get; set; } = string.Empty;

    [JsonPropertyName("turns")]
    public int Turns { get; set; }

    [JsonPropertyName("prompt_tokens")]
    public int PromptTokens { get; set; }

    [JsonPropertyName("completion_tokens")]
    public int CompletionTokens { get; set; }

    [JsonPropertyName("error_message")]
    public string? ErrorMessage { get; set; }
}

public class RunnerChallengeActionRequest
{
    /// <summary>
    /// Action: "get_info", "start_container", "stop_container", "renew_container"
    /// </summary>
    [JsonPropertyName("action")]
    public string Action { get; set; } = "get_info";
}

public class RunnerChallengeActionResponse
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("message")]
    public string Message { get; set; } = string.Empty;

    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    [JsonPropertyName("category")]
    public string Category { get; set; } = string.Empty;

    [JsonPropertyName("type")]
    public string Type { get; set; } = string.Empty;

    [JsonPropertyName("content")]
    public string Content { get; set; } = string.Empty;

    [JsonPropertyName("hints")]
    public List<string> Hints { get; set; } = [];

    [JsonPropertyName("is_container")]
    public bool IsContainer { get; set; }

    [JsonPropertyName("container_running")]
    public bool ContainerRunning { get; set; }

    [JsonPropertyName("target_host")]
    public string? TargetHost { get; set; }

    [JsonPropertyName("target_port")]
    public int? TargetPort { get; set; }

    [JsonPropertyName("container_entry")]
    public string? ContainerEntry { get; set; }

    [JsonPropertyName("allowed_origins")]
    public List<string> AllowedOrigins { get; set; } = [];

    [JsonPropertyName("attachment_file_name")]
    public string? AttachmentFileName { get; set; }
}

public class RunnerSubmitFlagRequest
{
    [JsonPropertyName("flag")]
    public string Flag { get; set; } = string.Empty;
}

public class RunnerSubmitFlagResponse
{
    [JsonPropertyName("accepted")]
    public bool Accepted { get; set; }

    [JsonPropertyName("status")]
    public string Status { get; set; } = string.Empty;

    [JsonPropertyName("message")]
    public string Message { get; set; } = string.Empty;
}

#endregion
