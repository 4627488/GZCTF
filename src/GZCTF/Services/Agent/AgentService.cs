using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using GZCTF.Hubs;
using GZCTF.Hubs.Clients;
using GZCTF.Models.Internal;
using GZCTF.Models.Request.Agent;
using GZCTF.Repositories.Interface;
using GZCTF.Services.Cache;
using GZCTF.Storage.Interface;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace GZCTF.Services.Agent;

public class AgentService(
    AppDbContext dbContext,
    IHttpClientFactory httpClientFactory,
    IOptionsSnapshot<AgentPolicy> agentPolicySnapshot,
    IConfiguration configuration,
    IBlobRepository blobRepository,
    IBlobStorage blobStorage,
    IGameInstanceRepository gameInstanceRepository,
    IContainerRepository containerRepository,
    ISubmissionRepository submissionRepository,
    IGameEventRepository gameEventRepository,
    IGameNoticeRepository gameNoticeRepository,
    CacheHelper cacheHelper,
    IHubContext<AgentHub, IAgentClient> agentHub,
    ILogger<AgentService> logger)
{
    public const string RunnerSecretHeader = "X-Runner-Secret";

    private static readonly HashSet<string> ReservedToolNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "challenge_control",
        "submit_flag"
    };

    public AgentPolicy Policy => agentPolicySnapshot.Value;

    public bool ValidateRunnerSecret(HttpRequest request)
    {
        var expected = Policy.RunnerSecret;
        if (string.IsNullOrEmpty(expected))
            return true;

        return request.Headers.TryGetValue(RunnerSecretHeader, out var actual) &&
               string.Equals(actual.ToString(), expected, StringComparison.Ordinal);
    }

    private HttpClient CreateRunnerClient()
    {
        var client = httpClientFactory.CreateClient("AgentRunner");
        client.BaseAddress = new Uri(Policy.RunnerEndpoint.TrimEnd('/') + "/");
        if (!string.IsNullOrEmpty(Policy.RunnerSecret))
            client.DefaultRequestHeaders.TryAddWithoutValidation(RunnerSecretHeader, Policy.RunnerSecret);
        return client;
    }

    private string GetCallbackBaseUrl()
    {
        var configured = configuration["AgentCallbackBaseUrl"];
        if (!string.IsNullOrWhiteSpace(configured))
            return configured.TrimEnd('/');

        return $"http://127.0.0.1:{Server.ServerPort}";
    }

    public async Task<(RunnerWasmDescribeResponse? Desc, string? Error)> DescribeWasmAsync(
        byte[] wasmBytes, CancellationToken token = default)
    {
        if (wasmBytes.Length < 4 ||
            wasmBytes[0] != 0x00 || wasmBytes[1] != 0x61 || wasmBytes[2] != 0x73 || wasmBytes[3] != 0x6D)
            return (null, "Invalid WASM binary header (expected \\0asm magic bytes).");

        try
        {
            using var client = CreateRunnerClient();
            using var content = new ByteArrayContent(wasmBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/wasm");

            using var resp = await client.PostAsync("internal/wasm/describe", content, token);
            if (!resp.IsSuccessStatusCode)
            {
                var errBody = await resp.Content.ReadAsStringAsync(token);
                return (null, $"WASM validation failed ({(int)resp.StatusCode}): {errBody}");
            }

            var desc = await resp.Content.ReadFromJsonAsync<RunnerWasmDescribeResponse>(cancellationToken: token);
            if (desc is null || string.IsNullOrWhiteSpace(desc.Name))
                return (null, "WASM describe() must return a non-empty 'name'.");

            if (desc.Name.Length > 64 || !desc.Name.All(c => char.IsLetterOrDigit(c) || c is '_' or '-'))
                return (null, "Tool name must be 1-64 characters of [a-zA-Z0-9_-].");

            if (ReservedToolNames.Contains(desc.Name))
                return (null, $"Tool name '{desc.Name}' is reserved by the platform.");

            return (desc, null);
        }
        catch (Exception ex)
        {
            logger.LogErrorMessage(ex, "Failed to contact Agent Runner for WASM describe");
            return (null, $"Failed to validate WASM via Agent Runner: {ex.Message}");
        }
    }

    public async Task<TeamAgentConfigModel> GetTeamConfigAsync(int participationId, CancellationToken token = default)
    {
        var cfg = await dbContext.TeamAgentConfigs
            .AsNoTracking()
            .FirstOrDefaultAsync(c => c.ParticipationId == participationId, token);

        var p = Policy;
        return new TeamAgentConfigModel
        {
            SystemPrompt = cfg?.SystemPrompt ?? string.Empty,
            DefaultSystemPrompt = p.DefaultSystemPrompt,
            Model = p.LlmModel,
            Enabled = p.Enabled,
            MaxRunsPerChallenge = p.MaxRunsPerChallenge,
            MaxConcurrentRunsPerTeam = p.MaxConcurrentRunsPerTeam,
            MaxTurns = p.MaxTurns,
            RunTimeoutSeconds = p.RunTimeoutSeconds,
            MaxWasmToolsPerTeam = p.MaxWasmToolsPerTeam,
            MaxWasmFileSizeBytes = p.MaxWasmFileSizeBytes,
            UpdatedAtUtc = cfg?.UpdatedAtUtc
        };
    }

    public async Task<TeamAgentConfigModel> UpdateTeamConfigAsync(
        int participationId, string systemPrompt, CancellationToken token = default)
    {
        var cfg = await dbContext.TeamAgentConfigs
            .FirstOrDefaultAsync(c => c.ParticipationId == participationId, token);

        if (cfg is null)
        {
            cfg = new TeamAgentConfig
            {
                ParticipationId = participationId,
                SystemPrompt = systemPrompt.Trim(),
                UpdatedAtUtc = DateTimeOffset.UtcNow
            };
            dbContext.TeamAgentConfigs.Add(cfg);
        }
        else
        {
            cfg.SystemPrompt = systemPrompt.Trim();
            cfg.UpdatedAtUtc = DateTimeOffset.UtcNow;
        }

        await dbContext.SaveChangesAsync(token);
        return await GetTeamConfigAsync(participationId, token);
    }

    public async Task<(TeamAgentToolModel? Tool, string? Error)> UploadWasmToolAsync(
        int participationId, IFormFile file, CancellationToken token = default)
    {
        var p = Policy;
        if (file.Length <= 0)
            return (null, "Uploaded WASM file is empty.");

        if (file.Length > p.MaxWasmFileSizeBytes)
            return (null, $"WASM file exceeds maximum size of {p.MaxWasmFileSizeBytes / (1024 * 1024)} MB.");

        var currentCount = await dbContext.TeamAgentTools
            .CountAsync(t => t.ParticipationId == participationId, token);

        await using var ms = new MemoryStream();
        await file.CopyToAsync(ms, token);
        var wasmBytes = ms.ToArray();

        var (desc, err) = await DescribeWasmAsync(wasmBytes, token);
        if (err is not null || desc is null)
            return (null, err ?? "Invalid WASM tool.");

        var existing = await dbContext.TeamAgentTools
            .FirstOrDefaultAsync(t => t.ParticipationId == participationId && t.Name == desc.Name, token);

        if (existing is null && currentCount >= p.MaxWasmToolsPerTeam)
            return (null, $"Maximum WASM tools per team ({p.MaxWasmToolsPerTeam}) reached.");

        ms.Position = 0;
        var blob = await blobRepository.CreateOrUpdateBlobFromStream(file.FileName, ms, token);

        var schemaJson = desc.Parameters is null
            ? """{"type":"object","properties":{}}"""
            : JsonSerializer.Serialize(desc.Parameters);

        if (existing is not null)
        {
            var oldHash = existing.FileHash;
            existing.Description = desc.Description.Length > 1024 ? desc.Description[..1024] : desc.Description;
            existing.ParametersSchemaJson = schemaJson;
            existing.FileHash = blob.Hash;
            existing.FileName = file.FileName;
            existing.FileSize = wasmBytes.Length;
            existing.IsEnabled = true;

            await dbContext.SaveChangesAsync(token);
            if (!string.Equals(oldHash, blob.Hash, StringComparison.Ordinal))
                await blobRepository.DeleteBlobByHash(oldHash, token);

            return (TeamAgentToolModel.FromEntity(existing), null);
        }

        var tool = new TeamAgentTool
        {
            ParticipationId = participationId,
            Name = desc.Name,
            Description = desc.Description.Length > 1024 ? desc.Description[..1024] : desc.Description,
            ParametersSchemaJson = schemaJson,
            FileHash = blob.Hash,
            FileName = file.FileName,
            FileSize = wasmBytes.Length,
            IsEnabled = true,
            CreatedAtUtc = DateTimeOffset.UtcNow
        };

        dbContext.TeamAgentTools.Add(tool);
        await dbContext.SaveChangesAsync(token);

        return (TeamAgentToolModel.FromEntity(tool), null);
    }

    public async Task<(AgentRunSummaryModel? Run, string? Error)> StartRunAsync(
        Game game,
        Participation participation,
        GameChallenge challenge,
        UserInfo user,
        CancellationToken token = default)
    {
        var p = Policy;
        if (!p.Enabled)
            return (null, "Autonomous Agent mode is currently disabled by administrator.");

        if (string.IsNullOrWhiteSpace(p.LlmApiKey))
            return (null, "LLM API key is not configured by administrator.");

        if (!challenge.IsAgentOnly || !challenge.IsEnabled)
            return (null, "This challenge is not enabled for autonomous Agent mode.");

        // Check active concurrent runs for this team
        var activeRuns = await dbContext.AgentRuns
            .CountAsync(r => r.ParticipationId == participation.Id &&
                             (r.Status == AgentRunStatus.Queued || r.Status == AgentRunStatus.Running), token);

        if (activeRuns >= p.MaxConcurrentRunsPerTeam)
            return (null, $"Maximum concurrent Agent runs per team ({p.MaxConcurrentRunsPerTeam}) reached.");

        // Check total runs per challenge for this team
        if (p.MaxRunsPerChallenge > 0)
        {
            var challengeRuns = await dbContext.AgentRuns
                .CountAsync(r => r.ParticipationId == participation.Id && r.ChallengeId == challenge.Id, token);

            if (challengeRuns >= p.MaxRunsPerChallenge)
                return (null, $"Maximum Agent runs for this challenge ({p.MaxRunsPerChallenge}) reached.");
        }

        // Ensure GameInstance exists
        var instance = await gameInstanceRepository.GetInstance(participation, challenge.Id, token);
        if (instance is null)
            return (null, "Challenge instance not found for your team.");

        var teamCfg = await dbContext.TeamAgentConfigs
            .AsNoTracking()
            .FirstOrDefaultAsync(c => c.ParticipationId == participation.Id, token);

        var systemPrompt = string.IsNullOrWhiteSpace(teamCfg?.SystemPrompt)
            ? p.DefaultSystemPrompt
            : teamCfg.SystemPrompt;

        var tools = await dbContext.TeamAgentTools
            .AsNoTracking()
            .Where(t => t.ParticipationId == participation.Id && t.IsEnabled)
            .OrderBy(t => t.Id)
            .ToListAsync(token);

        var run = new AgentRun
        {
            Id = Guid.NewGuid(),
            GameId = game.Id,
            ParticipationId = participation.Id,
            ChallengeId = challenge.Id,
            TriggeredByUserId = user.Id,
            Status = AgentRunStatus.Queued,
            Model = p.LlmModel,
            CreatedAtUtc = DateTimeOffset.UtcNow
        };

        dbContext.AgentRuns.Add(run);
        await dbContext.SaveChangesAsync(token);

        var callbackBase = GetCallbackBaseUrl();
        var attachment = instance.Attachment;
        var hasLocalAttachment = attachment is { Type: FileType.Local, LocalFile: not null };

        var maxTotalTokens = challenge.AgentMaxTotalTokens;
        var wasmFuelMillions = challenge.AgentWasmFuelMillions;
        var allowedOriginsRaw = challenge.AgentAllowedOrigins;
        if ((maxTotalTokens <= 0 || wasmFuelMillions <= 0 || string.IsNullOrWhiteSpace(allowedOriginsRaw))
            && challenge.SourceChallengeId is int srcChalId)
        {
            var srcLimits = await dbContext.GameChallenges.AsNoTracking()
                .Where(c => c.Id == srcChalId)
                .Select(c => new { c.AgentMaxTotalTokens, c.AgentWasmFuelMillions, c.AgentAllowedOrigins })
                .FirstOrDefaultAsync(token);
            if (srcLimits is not null)
            {
                if (maxTotalTokens <= 0) maxTotalTokens = srcLimits.AgentMaxTotalTokens;
                if (wasmFuelMillions <= 0) wasmFuelMillions = srcLimits.AgentWasmFuelMillions;
                if (string.IsNullOrWhiteSpace(allowedOriginsRaw)) allowedOriginsRaw = srcLimits.AgentAllowedOrigins;
            }
        }

        var request = new RunnerStartRunRequest
        {
            RunId = run.Id,
            UserId = $"gzctf-part-{participation.Id}",
            CallbackBaseUrl = callbackBase,
            LlmBaseUrl = p.LlmBaseUrl,
            LlmApiKey = p.LlmApiKey,
            LlmModel = p.LlmModel,
            LlmReasoningEffort = p.LlmReasoningEffort,
            SystemPrompt = systemPrompt,
            MaxTurns = p.MaxTurns,
            TimeoutSeconds = p.RunTimeoutSeconds,
            MaxTotalTokens = maxTotalTokens,
            WasmFuelMillions = wasmFuelMillions,
            AllowedOrigins = ParseAllowedOrigins(allowedOriginsRaw),
            HasAttachment = hasLocalAttachment,
            AttachmentFileName = hasLocalAttachment ? (challenge.FileName ?? attachment!.LocalFile!.Name) : null,
            AttachmentUrl = hasLocalAttachment ? $"{callbackBase}/api/internal/agent/runs/{run.Id}/attachment" : null,
            Tools = tools.Select(t => new RunnerToolSpec
            {
                Id = t.Id,
                Name = t.Name,
                Description = t.Description,
                ParametersSchemaJson = t.ParametersSchemaJson,
                WasmUrl = $"{callbackBase}/api/internal/agent/tools/{t.Id}/wasm"
            }).ToList()
        };

        try
        {
            using var client = CreateRunnerClient();
            using var resp = await client.PostAsJsonAsync("internal/runs", request, token);
            if (!resp.IsSuccessStatusCode)
            {
                var errText = await resp.Content.ReadAsStringAsync(token);
                run.Status = AgentRunStatus.Failed;
                run.ErrorMessage = $"Runner rejected start ({(int)resp.StatusCode}): {errText}";
                run.FinishedAtUtc = DateTimeOffset.UtcNow;
                await dbContext.SaveChangesAsync(token);
                return (null, run.ErrorMessage);
            }
        }
        catch (Exception ex)
        {
            logger.LogErrorMessage(ex, $"Failed to dispatch AgentRun {run.Id} to Runner");
            run.Status = AgentRunStatus.Failed;
            run.ErrorMessage = $"Failed to reach Agent Runner: {ex.Message}";
            run.FinishedAtUtc = DateTimeOffset.UtcNow;
            await dbContext.SaveChangesAsync(token);
            return (null, run.ErrorMessage);
        }

        return (AgentRunSummaryModel.FromEntity(run), null);
    }

    public async Task<bool> CancelRunAsync(AgentRun run, CancellationToken token = default)
    {
        if (run.Status is not (AgentRunStatus.Queued or AgentRunStatus.Running))
            return false;

        try
        {
            using var client = CreateRunnerClient();
            await client.PostAsync($"internal/runs/{run.Id}/cancel", null, token);
        }
        catch (Exception ex)
        {
            logger.LogErrorMessage(ex, $"Failed to notify Runner to cancel run {run.Id}");
        }

        run.Status = AgentRunStatus.Cancelled;
        run.FinishedAtUtc = DateTimeOffset.UtcNow;
        await dbContext.SaveChangesAsync(token);

        await agentHub.Clients.Group(AgentHub.RunGroup(run.Id))
            .ReceiveRunStatus(AgentRunSummaryModel.FromEntity(run));

        await CleanupAgentContainerIfIdleAsync(run, token);

        return true;
    }

    public async Task HandleTraceEventAsync(Guid runId, RunnerTraceCallbackRequest req, CancellationToken token = default)
    {
        var evt = new AgentTraceEvent
        {
            AgentRunId = runId,
            Seq = req.Seq,
            EventType = req.EventType,
            Content = req.Content,
            ToolName = req.ToolName,
            ToolCallId = req.ToolCallId,
            ToolArgsJson = req.ToolArgsJson,
            TimestampUtc = DateTimeOffset.UtcNow
        };

        if (req.Persist)
        {
            dbContext.AgentTraceEvents.Add(evt);
            await dbContext.SaveChangesAsync(token);
        }

        await agentHub.Clients.Group(AgentHub.RunGroup(runId))
            .ReceiveTraceEvent(AgentTraceEventModel.FromEntity(evt));
    }

    private static bool IsTerminalStatus(AgentRunStatus status) =>
        status is AgentRunStatus.Solved or AgentRunStatus.Failed or AgentRunStatus.Timeout or AgentRunStatus.Cancelled;

    private async Task CleanupAgentContainerIfIdleAsync(AgentRun run, CancellationToken token)
    {
        try
        {
            var hasOtherActiveRun = await dbContext.AgentRuns
                .AsNoTracking()
                .AnyAsync(r => r.Id != run.Id &&
                               r.ParticipationId == run.ParticipationId &&
                               r.ChallengeId == run.ChallengeId &&
                               (r.Status == AgentRunStatus.Queued || r.Status == AgentRunStatus.Running), token);

            if (hasOtherActiveRun)
                return;

            var instance = await dbContext.GameInstances
                .Include(i => i.Container)
                .FirstOrDefaultAsync(i => i.ParticipationId == run.ParticipationId &&
                                          i.ChallengeId == run.ChallengeId, token);

            if (instance?.Container is null)
                return;

            await containerRepository.DestroyContainer(instance.Container, token);
        }
        catch (Exception ex)
        {
            logger.LogErrorMessage(ex, $"Failed to reclaim Agent container after run {run.Id} ended");
        }
    }

    public async Task HandleStatusUpdateAsync(Guid runId, RunnerStatusCallbackRequest req, CancellationToken token = default)
    {
        var run = await dbContext.AgentRuns.FirstOrDefaultAsync(r => r.Id == runId, token);
        if (run is null)
            return;

        if (Enum.TryParse<AgentRunStatus>(req.Status, ignoreCase: true, out var parsedStatus))
        {
            // Prevent in-flight Runner callbacks (e.g. "Running") from reverting an already-terminal run
            // (especially after user-initiated Cancel or Solved).
            if (IsTerminalStatus(run.Status))
            {
                if (!IsTerminalStatus(parsedStatus) || run.Status == AgentRunStatus.Cancelled || run.Status == AgentRunStatus.Solved)
                {
                    await agentHub.Clients.Group(AgentHub.RunGroup(runId))
                        .ReceiveRunStatus(AgentRunSummaryModel.FromEntity(run));
                    return;
                }
            }

            run.Status = parsedStatus;
            if (parsedStatus == AgentRunStatus.Running && run.StartedAtUtc is null)
                run.StartedAtUtc = DateTimeOffset.UtcNow;

            if (IsTerminalStatus(parsedStatus))
                run.FinishedAtUtc = DateTimeOffset.UtcNow;
        }

        run.Turns = Math.Max(run.Turns, req.Turns);
        run.PromptTokens = Math.Max(run.PromptTokens, req.PromptTokens);
        run.CompletionTokens = Math.Max(run.CompletionTokens, req.CompletionTokens);
        if (req.ErrorMessage is not null)
            run.ErrorMessage = req.ErrorMessage.Length > 2048 ? req.ErrorMessage[..2048] : req.ErrorMessage;

        await dbContext.SaveChangesAsync(token);

        await agentHub.Clients.Group(AgentHub.RunGroup(runId))
            .ReceiveRunStatus(AgentRunSummaryModel.FromEntity(run));

        if (IsTerminalStatus(run.Status))
            await CleanupAgentContainerIfIdleAsync(run, token);
    }

    public async Task<RunnerChallengeActionResponse> HandleChallengeActionAsync(
        Guid runId, RunnerChallengeActionRequest req, CancellationToken token = default)
    {
        var run = await dbContext.AgentRuns
            .Include(r => r.Participation)
            .Include(r => r.TriggeredByUser)
            .FirstOrDefaultAsync(r => r.Id == runId, token);

        if (run is null)
            return new() { Ok = false, Message = "AgentRun not found." };

        var instance = await gameInstanceRepository.GetInstance(run.Participation, run.ChallengeId, token);
        if (instance is null)
            return new() { Ok = false, Message = "Challenge instance not found." };

        var allowedOriginsRaw = instance.Challenge.AgentAllowedOrigins;
        if (string.IsNullOrWhiteSpace(allowedOriginsRaw) && instance.Challenge.SourceChallengeId is int srcChalId)
        {
            allowedOriginsRaw = await dbContext.GameChallenges.AsNoTracking()
                .Where(c => c.Id == srcChalId)
                .Select(c => c.AgentAllowedOrigins)
                .FirstOrDefaultAsync(token);
        }
        var allowedOrigins = ParseAllowedOrigins(allowedOriginsRaw);

        var action = req.Action.Trim().ToLowerInvariant();
        string message = "OK";

        if (action == "start_container")
        {
            if (!instance.Challenge.Type.IsContainer())
                return BuildChallengeResponse(instance, false, "This challenge does not have a container.", allowedOrigins);

            if (instance.Container is { Status: ContainerStatus.Running })
            {
                message = "Container is already running.";
            }
            else
            {
                if (instance.Container is not null)
                    await containerRepository.DestroyContainer(instance.Container, token);

                var user = run.TriggeredByUser ?? run.Participation.Team.Captain;
                var (status, container) = await gameInstanceRepository.CreateContainer(
                    instance, run.Participation.Team, user, run.Participation.Game, token);

                if (status != TaskStatus.Success || container is null)
                    return BuildChallengeResponse(instance, false, $"Failed to start container ({status}).", allowedOrigins);

                instance.Container = container;
                message = "Container started successfully.";
            }
        }
        else if (action == "stop_container")
        {
            if (instance.Container is not null)
            {
                await containerRepository.DestroyContainer(instance.Container, token);
                instance.Container = null;
                message = "Container stopped.";
            }
            else
            {
                message = "No running container to stop.";
            }
        }
        else if (action == "renew_container")
        {
            if (instance.Container is null)
                return BuildChallengeResponse(instance, false, "No running container to renew.", allowedOrigins);

            await containerRepository.ExtendLifetime(instance.Container, TimeSpan.FromMinutes(30), token);
            message = "Container lifetime extended.";
        }

        return BuildChallengeResponse(instance, true, message, allowedOrigins);
    }

    private static List<string> ParseAllowedOrigins(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return [];

        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<string>();
        foreach (var part in raw.Split([',', ';', '\r', '\n', ' ', '\t'],
                     StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var normalized = part.TrimEnd('/');
            if (normalized.Length > 0 && seen.Add(normalized))
                result.Add(normalized);
        }
        return result;
    }

    private static RunnerChallengeActionResponse BuildChallengeResponse(
        GameInstance instance, bool ok, string message, List<string> allowedOrigins)
    {
        var container = instance.Container;
        var running = container is { Status: ContainerStatus.Running };
        // Always route Agent Runner directly to the internal cluster IP:Port (never public NodePort)
        var targetHost = running ? container!.IP : null;
        var targetPort = running ? container!.Port : (int?)null;

        return new RunnerChallengeActionResponse
        {
            Ok = ok,
            Message = message,
            Title = instance.Challenge.Title,
            Category = instance.Challenge.Category.ToString(),
            Type = instance.Challenge.Type.ToString(),
            Content = instance.Challenge.Content,
            Hints = instance.Challenge.Hints ?? [],
            IsContainer = instance.Challenge.Type.IsContainer(),
            ContainerRunning = running,
            TargetHost = targetHost,
            TargetPort = targetPort,
            ContainerEntry = running ? "sandbox://target" : null,
            AllowedOrigins = allowedOrigins,
            AttachmentFileName = instance.Attachment?.LocalFile is not null
                ? (instance.Challenge.FileName ?? instance.Attachment.LocalFile.Name)
                : null
        };
    }

    public async Task<RunnerSubmitFlagResponse> HandleSubmitFlagAsync(
        Guid runId, RunnerSubmitFlagRequest req, CancellationToken token = default)
    {
        if (string.IsNullOrWhiteSpace(req.Flag))
            return new() { Accepted = false, Status = "Invalid", Message = "Flag cannot be empty." };

        var run = await dbContext.AgentRuns
            .Include(r => r.Participation)
            .Include(r => r.TriggeredByUser)
            .FirstOrDefaultAsync(r => r.Id == runId, token);

        if (run is null)
            return new() { Accepted = false, Status = "NotFound", Message = "AgentRun not found." };

        var instance = await gameInstanceRepository.GetInstanceForSubmission(run.Participation, run.ChallengeId, token);
        if (instance is null)
            return new() { Accepted = false, Status = "NotFound", Message = "Challenge instance not found." };

        var submitter = run.TriggeredByUser ?? run.Participation.Team.Captain;

        var submission = new Submission
        {
            Game = run.Participation.Game,
            User = submitter,
            GameChallenge = instance.Challenge,
            Team = run.Participation.Team,
            Participation = run.Participation,
            Status = AnswerResult.FlagSubmitted,
            SubmitTimeUtc = DateTimeOffset.UtcNow,
            Answer = req.Flag.Trim()
        };

        submission = await submissionRepository.AddSubmission(submission, token);
        var (subType, answerResult) = await gameInstanceRepository.VerifyAnswer(submission, token);

        if (answerResult == AnswerResult.Accepted)
        {
            await gameEventRepository.AddEvent(
                GameEvent.FromSubmission(submission, subType, answerResult, StaticLocalizer), token);

            var submissionFreezeTime = instance.Challenge.ScoreFreezeTimeUtc ?? run.Participation.Game.EndTimeUtc;
            if (submissionFreezeTime > DateTimeOffset.UtcNow
                && submissionFreezeTime > submission.SubmitTimeUtc
                && subType is SubmissionType.FirstBlood or SubmissionType.SecondBlood or SubmissionType.ThirdBlood)
            {
                string? displayTitle = null;
                if (instance.Challenge.SourceChallengeId is int srcId)
                {
                    displayTitle = await dbContext.GameChallenges.AsNoTracking()
                        .Where(c => c.Id == srcId)
                        .Select(c => c.Title)
                        .FirstOrDefaultAsync(token);
                }

                await gameNoticeRepository.AddNotice(
                    GameNotice.FromSubmission(submission, subType, StaticLocalizer, displayTitle, byAgent: true),
                    token);
            }

            await cacheHelper.FlushScoreboardCache(submission.GameId, token);

            return new()
            {
                Accepted = true,
                Status = answerResult.ToString(),
                Message = "Flag accepted! Challenge solved."
            };
        }

        return new()
        {
            Accepted = false,
            Status = answerResult.ToString(),
            Message = $"Flag rejected ({answerResult})."
        };
    }

    public async Task<(Stream? Stream, string? FileName)> OpenAttachmentStreamAsync(Guid runId, CancellationToken token = default)
    {
        var run = await dbContext.AgentRuns
            .AsNoTracking()
            .Include(r => r.Participation)
            .FirstOrDefaultAsync(r => r.Id == runId, token);

        if (run is null)
            return (null, null);

        var instance = await gameInstanceRepository.GetInstance(run.Participation, run.ChallengeId, token);
        var localFile = instance?.Attachment?.LocalFile;
        if (localFile is null)
            return (null, null);

        var path = StoragePath.Combine(PathHelper.Uploads, localFile.Hash[..2], localFile.Hash[2..4], localFile.Hash);
        if (!await blobStorage.ExistsAsync(path, token))
            return (null, null);

        var stream = await blobStorage.OpenReadAsync(path, token);
        var fileName = instance!.Challenge.FileName ?? localFile.Name;
        return (stream, fileName);
    }

    public async Task<(Stream? Stream, string? FileName)> OpenToolWasmStreamAsync(int toolId, CancellationToken token = default)
    {
        var tool = await dbContext.TeamAgentTools
            .AsNoTracking()
            .FirstOrDefaultAsync(t => t.Id == toolId, token);

        if (tool is null)
            return (null, null);

        var path = StoragePath.Combine(PathHelper.Uploads, tool.FileHash[..2], tool.FileHash[2..4], tool.FileHash);
        if (!await blobStorage.ExistsAsync(path, token))
            return (null, null);

        var stream = await blobStorage.OpenReadAsync(path, token);
        return (stream, tool.FileName);
    }
}
