using System.ComponentModel.DataAnnotations;
using GZCTF.Extensions;

namespace GZCTF.Models.Request.Edit;

/// <summary>
/// Challenge update information (Edit)
/// </summary>
public class ChallengeUpdateModel
{
    /// <summary>
    /// Challenge title
    /// </summary>
    [MinLength(1, ErrorMessageResourceName = nameof(Resources.Program.Model_TitleTooShort),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public string? Title { get; set; }

    /// <summary>
    /// Challenge content
    /// </summary>
    public string? Content { get; set; }

    /// <summary>
    /// Flag template, used to generate Flag based on Token and challenge/game information
    /// </summary>
    [MaxLength(Limits.MaxFlagTemplateLength, ErrorMessageResourceName = nameof(Resources.Program.Model_FlagTooLong),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public string? FlagTemplate { get; set; }

    /// <summary>
    /// Challenge category
    /// </summary>
    public ChallengeCategory? Category { get; set; }

    /// <summary>
    /// Challenge hints
    /// </summary>
    public List<string>? Hints { get; set; }

    /// <summary>
    /// Is the challenge enabled
    /// </summary>
    public bool? IsEnabled { get; set; }

    /// <summary>
    /// Enable autonomous Agent solving mode (creates/enables an Agent-only mirrored challenge)
    /// </summary>
    public bool? EnableAgentMode { get; set; }

    /// <summary>
    /// Maximum total LLM tokens (prompt + completion) per Agent run for this challenge (0 = unlimited)
    /// </summary>
    [Range(0, 10_000_000, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? AgentMaxTotalTokens { get; set; }

    /// <summary>
    /// Maximum Wasmtime fuel per tool invocation in millions (0 = default 500M)
    /// </summary>
    [Range(0, 100_000, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? AgentWasmFuelMillions { get; set; }

    /// <summary>
    /// Comma/newline-separated allowed external HTTP/HTTPS origins or hostnames for Agent WASM tools
    /// </summary>
    [MaxLength(2048)]
    public string? AgentAllowedOrigins { get; set; }

    /// <summary>
    /// Unified file name
    /// </summary>
    public string? FileName { get; set; }

    /// <summary>
    /// The deadline of the challenge, null means no deadline
    /// </summary>
    public DateTimeOffset? DeadlineUtc { get; set; }

    /// <summary>
    /// Maximum number of flag submissions allowed per team for this challenge (0 = no limit)
    /// </summary>
    [Range(0, 10000, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? SubmissionLimit { get; set; }

    /// <summary>
    /// Container image name and tag
    /// </summary>
    public string? ContainerImage { get; set; }

    /// <summary>
    /// Memory limit (MB)
    /// </summary>
    [Range(32, 1048576, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? MemoryLimit { get; set; }

    /// <summary>
    /// CPU limit (0.1 CPUs)
    /// </summary>
    [Range(1, 1024, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? CPUCount { get; set; }

    /// <summary>
    /// Storage limit (MB)
    /// </summary>
    [Range(0, 1048576, ErrorMessageResourceName = nameof(Resources.Program.Model_OutOfRange),
        ErrorMessageResourceType = typeof(Resources.Program))]
    public int? StorageLimit { get; set; }

    /// <summary>
    /// Container exposed port
    /// </summary>
    public int? ExposePort { get; set; }

    /// <summary>
    /// Container network mode
    /// </summary>
    public NetworkMode? NetworkMode { get; set; }

    /// <summary>
    /// Is traffic capture enabled (disabled by default)
    /// </summary>
    public bool? EnableTrafficCapture { get; set; }

    /// <summary>
    /// Is blood bonus disabled (enable by default)
    /// </summary>
    public bool? DisableBloodBonus { get; set; }

    /// <summary>
    /// Initial score
    /// </summary>
    public int? OriginalScore { get; set; }

    /// <summary>
    /// Minimum score rate
    /// </summary>
    [Range(0, 1)]
    public double? MinScoreRate { get; set; }

    /// <summary>
    /// Difficulty coefficient
    /// </summary>
    public double? Difficulty { get; set; }

    /// <summary>
    /// Check if hints are updated
    /// </summary>
    /// <param name="originalHash">Original hash</param>
    /// <returns></returns>
    internal bool IsHintUpdated(int? originalHash) =>
        Hints is not null && Hints.GetSetHashCode() != originalHash;

    /// <summary>
    /// Score freeze time. After this moment accepted submissions no longer gain points.
    /// </summary>
    public DateTimeOffset? ScoreFreezeTimeUtc { get; set; }

    /// <summary>
    /// Whether to clear the score freeze time setting.
    /// </summary>
    public bool? ClearScoreFreezeTime { get; set; }

    /// <summary>
    /// Check if the Flag template is valid
    /// </summary>
    /// <returns></returns>
    internal bool IsValidFlagTemplate() =>
        !string.IsNullOrWhiteSpace(FlagTemplate) && new DynamicFlagGenerator(FlagTemplate).IsValid();
}
