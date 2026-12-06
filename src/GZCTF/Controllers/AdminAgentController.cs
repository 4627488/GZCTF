using System.Net.Mime;
using GZCTF.Middlewares;
using GZCTF.Models.Request.Agent;
using GZCTF.Services.Agent;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace GZCTF.Controllers;

/// <summary>
/// Admin APIs for auditing all Agent runs, traces, prompts, and tools in a game
/// </summary>
[RequireMonitor]
[ApiController]
[Route("api/admin/games/{id:int}/agent")]
[Produces(MediaTypeNames.Application.Json)]
public class AdminAgentController(
    AppDbContext dbContext,
    AgentService agentService) : ControllerBase
{
    [HttpGet("runs")]
    [ProducesResponseType(typeof(AdminAgentRunSummaryModel[]), StatusCodes.Status200OK)]
    public async Task<IActionResult> ListRuns(
        [FromRoute] int id,
        [FromQuery] string? status = null,
        [FromQuery] string? keyword = null,
        [FromQuery] int count = 100,
        [FromQuery] int skip = 0,
        CancellationToken token = default)
    {
        count = Math.Clamp(count, 1, 200);
        skip = Math.Max(0, skip);

        var query = dbContext.AgentRuns
            .AsNoTracking()
            .Where(r => r.GameId == id);

        if (!string.IsNullOrWhiteSpace(status) &&
            Enum.TryParse<AgentRunStatus>(status, ignoreCase: true, out var parsedStatus))
        {
            query = query.Where(r => r.Status == parsedStatus);
        }

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var kw = keyword.Trim().ToLower();
            query = query.Where(r =>
                r.Participation.Team.Name.ToLower().Contains(kw) ||
                r.Challenge.Title.ToLower().Contains(kw));
        }

        var rows = await query
            .OrderByDescending(r => r.CreatedAtUtc)
            .Skip(skip)
            .Take(count)
            .Select(r => new AdminAgentRunSummaryModel
            {
                Id = r.Id,
                ChallengeId = r.ChallengeId,
                ChallengeTitle = r.Challenge.Title,
                ParticipationId = r.ParticipationId,
                TeamId = r.Participation.TeamId,
                TeamName = r.Participation.Team.Name,
                TriggeredByUserName = r.TriggeredByUser != null ? r.TriggeredByUser.UserName : null,
                Status = r.Status.ToString(),
                Model = r.Model,
                Turns = r.Turns,
                PromptTokens = r.PromptTokens,
                CompletionTokens = r.CompletionTokens,
                ErrorMessage = r.ErrorMessage,
                CreatedAtUtc = r.CreatedAtUtc,
                StartedAtUtc = r.StartedAtUtc,
                FinishedAtUtc = r.FinishedAtUtc,
                EventCount = r.Events.Count
            })
            .ToArrayAsync(token);

        return Ok(rows);
    }

    [HttpGet("runs/{runId:guid}")]
    [ProducesResponseType(typeof(AdminAgentRunDetailModel), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(RequestResponse), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> GetRunDetail([FromRoute] int id, [FromRoute] Guid runId,
        CancellationToken token = default)
    {
        var run = await dbContext.AgentRuns
            .AsNoTracking()
            .Include(r => r.Challenge)
            .Include(r => r.Participation).ThenInclude(p => p.Team)
            .Include(r => r.TriggeredByUser)
            .Include(r => r.Events.OrderBy(e => e.Seq))
            .FirstOrDefaultAsync(r => r.GameId == id && r.Id == runId, token);

        if (run is null)
            return NotFound(new RequestResponse("Agent run not found.", StatusCodes.Status404NotFound));

        var cfg = await dbContext.TeamAgentConfigs
            .AsNoTracking()
            .FirstOrDefaultAsync(c => c.ParticipationId == run.ParticipationId, token);

        var tools = await dbContext.TeamAgentTools
            .AsNoTracking()
            .Where(t => t.ParticipationId == run.ParticipationId)
            .OrderBy(t => t.Id)
            .ToListAsync(token);

        return Ok(new AdminAgentRunDetailModel
        {
            Id = run.Id,
            ChallengeId = run.ChallengeId,
            ChallengeTitle = run.Challenge.Title,
            ParticipationId = run.ParticipationId,
            TeamId = run.Participation.TeamId,
            TeamName = run.Participation.Team.Name,
            TriggeredByUserName = run.TriggeredByUser?.UserName,
            Status = run.Status.ToString(),
            Model = run.Model,
            Turns = run.Turns,
            PromptTokens = run.PromptTokens,
            CompletionTokens = run.CompletionTokens,
            ErrorMessage = run.ErrorMessage,
            CreatedAtUtc = run.CreatedAtUtc,
            StartedAtUtc = run.StartedAtUtc,
            FinishedAtUtc = run.FinishedAtUtc,
            EventCount = run.Events.Count,
            SystemPrompt = string.IsNullOrWhiteSpace(cfg?.SystemPrompt)
                ? agentService.Policy.DefaultSystemPrompt
                : cfg.SystemPrompt,
            Tools = tools.Select(TeamAgentToolModel.FromEntity).ToList(),
            Events = run.Events.Select(AgentTraceEventModel.FromEntity).ToList()
        });
    }

    [HttpPost("runs/{runId:guid}/cancel")]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public async Task<IActionResult> CancelRun([FromRoute] int id, [FromRoute] Guid runId,
        CancellationToken token = default)
    {
        var run = await dbContext.AgentRuns
            .FirstOrDefaultAsync(r => r.GameId == id && r.Id == runId, token);

        if (run is null)
            return NotFound(new RequestResponse("Agent run not found.", StatusCodes.Status404NotFound));

        await agentService.CancelRunAsync(run, token);
        return Ok();
    }
}
