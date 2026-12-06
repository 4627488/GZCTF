using System.Net.Mime;
using GZCTF.Middlewares;
using GZCTF.Models.Request.Agent;
using GZCTF.Repositories.Interface;
using GZCTF.Services.Agent;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace GZCTF.Controllers;

/// <summary>
/// Autonomous Agent configuration, WASM tool management, and run execution APIs
/// </summary>
[RequireUser]
[ApiController]
[Route("api/game/{id:int}/agent")]
[Produces(MediaTypeNames.Application.Json)]
public class AgentController(
    AppDbContext dbContext,
    UserManager<UserInfo> userManager,
    IGameRepository gameRepository,
    IGameChallengeRepository challengeRepository,
    IParticipationRepository participationRepository,
    IBlobRepository blobRepository,
    AgentService agentService) : ControllerBase
{
    private async Task<(Game? Game, Participation? Participation, UserInfo? User, IActionResult? Error)>
        ResolveTeamContextAsync(int gameId, CancellationToken token)
    {
        var user = await userManager.GetUserAsync(User);
        if (user is null)
            return (null, null, null, Unauthorized());

        var game = await gameRepository.GetGameById(gameId, token);
        if (game is null)
            return (null, null, null, NotFound(new RequestResponse("Game not found.", StatusCodes.Status404NotFound)));

        var participation = await participationRepository.GetParticipation(user.Id, game.Id, token);
        if (participation is null || participation.Status != ParticipationStatus.Accepted)
            return (null, null, null, BadRequest(new RequestResponse("You are not an active participant in this game.")));

        return (game, participation, user, null);
    }

    [HttpGet("config")]
    [ProducesResponseType(typeof(TeamAgentConfigModel), StatusCodes.Status200OK)]
    public async Task<IActionResult> GetConfig([FromRoute] int id, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        return Ok(await agentService.GetTeamConfigAsync(part!.Id, token));
    }

    [HttpPut("config")]
    [ProducesResponseType(typeof(TeamAgentConfigModel), StatusCodes.Status200OK)]
    public async Task<IActionResult> UpdateConfig([FromRoute] int id, [FromBody] TeamAgentConfigUpdateModel model,
        CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        return Ok(await agentService.UpdateTeamConfigAsync(part!.Id, model.SystemPrompt, token));
    }

    [HttpGet("tools")]
    [ProducesResponseType(typeof(TeamAgentToolModel[]), StatusCodes.Status200OK)]
    public async Task<IActionResult> ListTools([FromRoute] int id, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var tools = await dbContext.TeamAgentTools
            .AsNoTracking()
            .Where(t => t.ParticipationId == part!.Id)
            .OrderByDescending(t => t.CreatedAtUtc)
            .ToListAsync(token);

        return Ok(tools.Select(TeamAgentToolModel.FromEntity).ToArray());
    }

    [HttpPost("tools")]
    [ProducesResponseType(typeof(TeamAgentToolModel), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(RequestResponse), StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> UploadTool([FromRoute] int id, IFormFile file, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var (tool, uploadErr) = await agentService.UploadWasmToolAsync(part!.Id, file, token);
        if (uploadErr is not null || tool is null)
            return BadRequest(new RequestResponse(uploadErr ?? "Failed to upload WASM tool."));

        return Ok(tool);
    }

    [HttpPatch("tools/{toolId:int}")]
    [ProducesResponseType(typeof(TeamAgentToolModel), StatusCodes.Status200OK)]
    public async Task<IActionResult> ToggleTool([FromRoute] int id, [FromRoute] int toolId,
        [FromBody] TeamAgentToolToggleModel model, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var tool = await dbContext.TeamAgentTools
            .FirstOrDefaultAsync(t => t.Id == toolId && t.ParticipationId == part!.Id, token);

        if (tool is null)
            return NotFound(new RequestResponse("Tool not found.", StatusCodes.Status404NotFound));

        tool.IsEnabled = model.IsEnabled;
        await dbContext.SaveChangesAsync(token);

        return Ok(TeamAgentToolModel.FromEntity(tool));
    }

    [HttpDelete("tools/{toolId:int}")]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public async Task<IActionResult> DeleteTool([FromRoute] int id, [FromRoute] int toolId, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var tool = await dbContext.TeamAgentTools
            .FirstOrDefaultAsync(t => t.Id == toolId && t.ParticipationId == part!.Id, token);

        if (tool is null)
            return NotFound(new RequestResponse("Tool not found.", StatusCodes.Status404NotFound));

        var hash = tool.FileHash;
        dbContext.TeamAgentTools.Remove(tool);
        await dbContext.SaveChangesAsync(token);
        await blobRepository.DeleteBlobByHash(hash, token);

        return Ok();
    }

    [HttpGet("challenges/{challengeId:int}/runs")]
    [ProducesResponseType(typeof(AgentRunSummaryModel[]), StatusCodes.Status200OK)]
    public async Task<IActionResult> ListChallengeRuns([FromRoute] int id, [FromRoute] int challengeId,
        CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var runs = await dbContext.AgentRuns
            .AsNoTracking()
            .Where(r => r.ParticipationId == part!.Id && r.ChallengeId == challengeId)
            .OrderByDescending(r => r.CreatedAtUtc)
            .Take(20)
            .ToListAsync(token);

        return Ok(runs.Select(AgentRunSummaryModel.FromEntity).ToArray());
    }

    [HttpPost("challenges/{challengeId:int}/runs")]
    [ProducesResponseType(typeof(AgentRunSummaryModel), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(RequestResponse), StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> StartChallengeRun([FromRoute] int id, [FromRoute] int challengeId,
        CancellationToken token)
    {
        var (game, part, user, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        if (!game!.IsActive && !game.PracticeMode)
            return BadRequest(new RequestResponse("Game is not currently active."));

        var challenge = await challengeRepository.GetChallenge(id, challengeId, token);
        if (challenge is null || !challenge.IsEnabled)
            return NotFound(new RequestResponse("Challenge not found.", StatusCodes.Status404NotFound));

        var (run, runErr) = await agentService.StartRunAsync(game, part!, challenge, user!, token);
        if (runErr is not null || run is null)
            return BadRequest(new RequestResponse(runErr ?? "Failed to start Agent run."));

        return Ok(run);
    }

    [HttpGet("runs/{runId:guid}")]
    [ProducesResponseType(typeof(AgentRunDetailModel), StatusCodes.Status200OK)]
    public async Task<IActionResult> GetRunDetail([FromRoute] int id, [FromRoute] Guid runId, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var run = await dbContext.AgentRuns
            .AsNoTracking()
            .Include(r => r.Events.OrderBy(e => e.Seq))
            .FirstOrDefaultAsync(r => r.Id == runId && r.ParticipationId == part!.Id, token);

        if (run is null)
            return NotFound(new RequestResponse("Agent run not found.", StatusCodes.Status404NotFound));

        return Ok(new AgentRunDetailModel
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
            FinishedAtUtc = run.FinishedAtUtc,
            Events = run.Events.Select(AgentTraceEventModel.FromEntity).ToList()
        });
    }

    [HttpPost("runs/{runId:guid}/cancel")]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public async Task<IActionResult> CancelRun([FromRoute] int id, [FromRoute] Guid runId, CancellationToken token)
    {
        var (_, part, _, err) = await ResolveTeamContextAsync(id, token);
        if (err is not null)
            return err;

        var run = await dbContext.AgentRuns
            .FirstOrDefaultAsync(r => r.Id == runId && r.ParticipationId == part!.Id, token);

        if (run is null)
            return NotFound(new RequestResponse("Agent run not found.", StatusCodes.Status404NotFound));

        await agentService.CancelRunAsync(run, token);
        return Ok();
    }
}
