using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;
using GZCTF.Models.Request.Edit;

namespace GZCTF.Models.Data;

public class GameChallenge : Challenge
{
    /// <summary>
    /// Whether to record traffic
    /// </summary>
    public bool EnableTrafficCapture { get; set; }

    /// <summary>
    /// Whether to disable blood bonus
    /// </summary>
    public bool DisableBloodBonus { get; set; }

    /// <summary>
    /// The time after which accepted submissions no longer award score
    /// </summary>
    public DateTimeOffset? ScoreFreezeTimeUtc { get; set; }

    /// <summary>
    /// Initial score
    /// </summary>
    [Required]
    public int OriginalScore { get; set; } = 1000;

    /// <summary>
    /// Minimum score rate
    /// </summary>
    [Required]
    [Range(0, 1)]
    public double MinScoreRate { get; set; } = 0.25;

    /// <summary>
    /// Difficulty coefficient
    /// </summary>
    [Required]
    public double Difficulty { get; set; } = 5;

    /// <summary>
    /// Current score of the challenge
    /// </summary>
    [NotMapped]
    public int CurrentScore => CalculateChallengeScore(
        OriginalScore,
        MinScoreRate,
        Difficulty,
        FirstSolves?.Count ?? 0);


    internal static int CalculateChallengeScore(int originalScore, double minScoreRate, double difficulty,
        int acceptedCount)
    {
        if (acceptedCount <= 1)
            return originalScore;

        return (int)Math.Floor(
            originalScore *
            (minScoreRate + (1.0 - minScoreRate) * Math.Exp((1 - acceptedCount) / difficulty)));
    }

    internal void Update(ChallengeUpdateModel model)
    {
        Title = model.Title ?? Title;
        Content = model.Content ?? Content;
        Category = model.Category ?? Category;
        Hints = model.Hints ?? Hints;
        CPUCount = model.CPUCount ?? CPUCount;
        MemoryLimit = model.MemoryLimit ?? MemoryLimit;
        StorageLimit = model.StorageLimit ?? StorageLimit;
        ContainerImage = model.ContainerImage?.Trim() ?? ContainerImage;
        ExposePort = model.ExposePort ?? ExposePort;
        NetworkMode = model.NetworkMode ?? NetworkMode;
        OriginalScore = model.OriginalScore ?? OriginalScore;
        MinScoreRate = model.MinScoreRate ?? MinScoreRate;
        Difficulty = model.Difficulty ?? Difficulty;
        FileName = model.FileName ?? FileName;
        DisableBloodBonus = model.DisableBloodBonus ?? DisableBloodBonus;
        SubmissionLimit = model.SubmissionLimit ?? SubmissionLimit;
        AgentMaxTotalTokens = model.AgentMaxTotalTokens ?? AgentMaxTotalTokens;
        AgentWasmFuelMillions = model.AgentWasmFuelMillions ?? AgentWasmFuelMillions;
        if (model.AgentAllowedOrigins is { } origins)
            AgentAllowedOrigins = string.IsNullOrWhiteSpace(origins) ? null : origins.Trim();

        // isEnabled should be updated alone
        IsEnabled = model.IsEnabled ?? IsEnabled;

        // only set DeadlineUtc to null when pass DateTimeOffset.MinValue (but not null)
        if (model.DeadlineUtc is { } time)
            DeadlineUtc = time.ToUnixTimeSeconds() == 0 ? null : time;

        // only set FlagTemplate to null when pass an empty string (but not null)
        if (model.FlagTemplate is { } template)
            FlagTemplate = string.IsNullOrWhiteSpace(template) ? null : template;

        // Container only
        EnableTrafficCapture = Type.IsContainer() && (model.EnableTrafficCapture ?? EnableTrafficCapture);

        if (model.ScoreFreezeTimeUtc is not null)
            ScoreFreezeTimeUtc = model.ScoreFreezeTimeUtc;
        else if (model.ClearScoreFreezeTime == true)
            ScoreFreezeTimeUtc = null;
    }

    /// <summary>
    /// Whether this challenge is an Agent-only mirrored challenge
    /// </summary>
    public bool IsAgentOnly { get; set; }

    /// <summary>
    /// Maximum total LLM tokens (prompt + completion) per Agent run for this challenge (0 = unlimited)
    /// </summary>
    public int AgentMaxTotalTokens { get; set; }

    /// <summary>
    /// Maximum Wasmtime fuel per tool invocation in millions (0 = default 500M)
    /// </summary>
    public int AgentWasmFuelMillions { get; set; }

    /// <summary>
    /// Comma/newline-separated allowed external HTTP/HTTPS origins or hostnames for Agent WASM tools
    /// (e.g. "https://kube-maze.cafebabe.top" or "kube-maze.cafebabe.top")
    /// </summary>
    [MaxLength(2048)]
    public string? AgentAllowedOrigins { get; set; }

    /// <summary>
    /// Source challenge ID when this challenge is an Agent-only mirror
    /// </summary>
    public int? SourceChallengeId { get; set; }

    /// <summary>
    /// Source challenge navigation (for Agent-only mirror)
    /// </summary>
    public GameChallenge? SourceChallenge { get; set; }

    /// <summary>
    /// Linked Agent-only mirror challenge (for normal challenge)
    /// </summary>
    public GameChallenge? AgentMirrorChallenge { get; set; }

    internal void SyncFromSource(GameChallenge source)
    {
        Title = source.Title;
        Content = source.Content;
        Category = source.Category;
        Type = source.Type;
        Hints = source.Hints is null ? null : [.. source.Hints];
        DeadlineUtc = source.DeadlineUtc;
        SubmissionLimit = source.SubmissionLimit;
        AgentMaxTotalTokens = source.AgentMaxTotalTokens;
        AgentWasmFuelMillions = source.AgentWasmFuelMillions;
        AgentAllowedOrigins = source.AgentAllowedOrigins;
        ContainerImage = source.ContainerImage;
        MemoryLimit = source.MemoryLimit;
        StorageLimit = source.StorageLimit;
        CPUCount = source.CPUCount;
        ExposePort = source.ExposePort;
        NetworkMode = source.NetworkMode;
        FileName = source.FileName;
        FlagTemplate = source.FlagTemplate;
        AttachmentId = source.AttachmentId;
        EnableTrafficCapture = source.EnableTrafficCapture;
        DisableBloodBonus = source.DisableBloodBonus;
        ScoreFreezeTimeUtc = source.ScoreFreezeTimeUtc;
        OriginalScore = source.OriginalScore;
        MinScoreRate = source.MinScoreRate;
        Difficulty = source.Difficulty;
    }

    #region Db Relationship

    /// <summary>
    /// Submissions
    /// </summary>
    public List<Submission> Submissions { get; set; } = [];

    /// <summary>
    /// Challenge instances
    /// </summary>
    public List<GameInstance> Instances { get; set; } = [];

    /// <summary>
    /// Teams that activated the challenge
    /// </summary>
    public HashSet<Participation> Teams { get; set; } = [];

    /// <summary>
    /// Configurations for divisions
    /// </summary>
    public HashSet<DivisionChallengeConfig> DivisionConfigs { get; set; } = [];

    /// <summary>
    /// First solves recorded for this challenge.
    /// </summary>
    public List<FirstSolve>? FirstSolves { get; set; } = [];

    /// <summary>
    /// Game ID
    /// </summary>
    public int GameId { get; set; }

    /// <summary>
    /// Game object
    /// </summary>
    public Game Game { get; set; } = null!;

    #endregion Db Relationship
}
