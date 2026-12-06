using System.ComponentModel.DataAnnotations;
using Microsoft.EntityFrameworkCore;

namespace GZCTF.Models.Data;

/// <summary>
/// Per-team (Participation) global Agent configuration.
/// </summary>
[Index(nameof(ParticipationId), IsUnique = true)]
public class TeamAgentConfig
{
    [Key]
    public int Id { get; set; }

    [Required]
    public int ParticipationId { get; set; }

    public Participation Participation { get; set; } = null!;

    /// <summary>
    /// Team-wide system prompt used for all Agent runs in this game.
    /// </summary>
    [MaxLength(16384)]
    public string SystemPrompt { get; set; } = string.Empty;

    public DateTimeOffset UpdatedAtUtc { get; set; } = DateTimeOffset.UtcNow;
}

/// <summary>
/// Per-team (Participation) uploaded WASM tool callable by the Agent.
/// </summary>
[Index(nameof(ParticipationId))]
[Index(nameof(ParticipationId), nameof(Name), IsUnique = true)]
public class TeamAgentTool
{
    [Key]
    public int Id { get; set; }

    [Required]
    public int ParticipationId { get; set; }

    public Participation Participation { get; set; } = null!;

    /// <summary>
    /// Tool name exported by WASM describe()
    /// </summary>
    [Required]
    [MaxLength(64)]
    public string Name { get; set; } = string.Empty;

    /// <summary>
    /// Tool description exported by WASM describe()
    /// </summary>
    [MaxLength(1024)]
    public string Description { get; set; } = string.Empty;

    /// <summary>
    /// JSON Schema for tool parameters exported by WASM describe()
    /// </summary>
    [Required]
    public string ParametersSchemaJson { get; set; } = "{}";

    /// <summary>
    /// Stored WASM file hash (LocalFile)
    /// </summary>
    [Required]
    [MaxLength(64)]
    public string FileHash { get; set; } = string.Empty;

    [Required]
    [MaxLength(256)]
    public string FileName { get; set; } = string.Empty;

    public long FileSize { get; set; }

    public bool IsEnabled { get; set; } = true;

    public DateTimeOffset CreatedAtUtc { get; set; } = DateTimeOffset.UtcNow;
}

public enum AgentRunStatus
{
    Queued = 0,
    Running = 1,
    Solved = 2,
    Failed = 3,
    Timeout = 4,
    Cancelled = 5
}

/// <summary>
/// A single execution run of a team's Agent on an Agent-only challenge.
/// </summary>
[Index(nameof(ParticipationId), nameof(ChallengeId))]
[Index(nameof(Status))]
public class AgentRun
{
    [Key]
    public Guid Id { get; set; } = Guid.NewGuid();

    public int GameId { get; set; }

    [Required]
    public int ParticipationId { get; set; }

    public Participation Participation { get; set; } = null!;

    [Required]
    public int ChallengeId { get; set; }

    public GameChallenge Challenge { get; set; } = null!;

    public Guid? TriggeredByUserId { get; set; }

    public UserInfo? TriggeredByUser { get; set; }

    public AgentRunStatus Status { get; set; } = AgentRunStatus.Queued;

    [MaxLength(128)]
    public string Model { get; set; } = string.Empty;

    public int Turns { get; set; }

    public int PromptTokens { get; set; }

    public int CompletionTokens { get; set; }

    [MaxLength(2048)]
    public string? ErrorMessage { get; set; }

    public DateTimeOffset CreatedAtUtc { get; set; } = DateTimeOffset.UtcNow;

    public DateTimeOffset? StartedAtUtc { get; set; }

    public DateTimeOffset? FinishedAtUtc { get; set; }

    public List<AgentTraceEvent> Events { get; set; } = [];
}

/// <summary>
/// Ordered trace event emitted during an Agent run (thinking, assistant output, tool call, tool result, status, error).
/// </summary>
[Index(nameof(AgentRunId), nameof(Seq))]
public class AgentTraceEvent
{
    [Key]
    public long Id { get; set; }

    [Required]
    public Guid AgentRunId { get; set; }

    public AgentRun AgentRun { get; set; } = null!;

    public int Seq { get; set; }

    /// <summary>
    /// Event kind: "system", "thinking", "assistant", "tool_call", "tool_result", "status", "error"
    /// </summary>
    [Required]
    [MaxLength(32)]
    public string EventType { get; set; } = string.Empty;

    public string Content { get; set; } = string.Empty;

    [MaxLength(64)]
    public string? ToolName { get; set; }

    [MaxLength(128)]
    public string? ToolCallId { get; set; }

    public string? ToolArgsJson { get; set; }

    public DateTimeOffset TimestampUtc { get; set; } = DateTimeOffset.UtcNow;
}
