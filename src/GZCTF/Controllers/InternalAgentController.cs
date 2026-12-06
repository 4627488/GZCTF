using System.Net.Mime;
using GZCTF.Models.Request.Agent;
using GZCTF.Services.Agent;
using Microsoft.AspNetCore.Mvc;

namespace GZCTF.Controllers;

/// <summary>
/// Internal callback APIs consumed by the Rust Wasmtime Agent Runner service
/// </summary>
[ApiController]
[Route("api/internal/agent")]
[ApiExplorerSettings(IgnoreApi = true)]
public class InternalAgentController(AgentService agentService) : ControllerBase
{
    private IActionResult? CheckSecret() =>
        agentService.ValidateRunnerSecret(Request) ? null : Unauthorized();

    [HttpPost("runs/{runId:guid}/events")]
    public async Task<IActionResult> PostEvent([FromRoute] Guid runId, [FromBody] RunnerTraceCallbackRequest req,
        CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        await agentService.HandleTraceEventAsync(runId, req, token);
        return Ok();
    }

    [HttpPost("runs/{runId:guid}/status")]
    public async Task<IActionResult> PostStatus([FromRoute] Guid runId, [FromBody] RunnerStatusCallbackRequest req,
        CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        await agentService.HandleStatusUpdateAsync(runId, req, token);
        return Ok();
    }

    [HttpPost("runs/{runId:guid}/challenge")]
    public async Task<IActionResult> ChallengeAction([FromRoute] Guid runId,
        [FromBody] RunnerChallengeActionRequest req, CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        var res = await agentService.HandleChallengeActionAsync(runId, req, token);
        return Ok(res);
    }

    [HttpPost("runs/{runId:guid}/submit")]
    public async Task<IActionResult> SubmitFlag([FromRoute] Guid runId, [FromBody] RunnerSubmitFlagRequest req,
        CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        var res = await agentService.HandleSubmitFlagAsync(runId, req, token);
        return Ok(res);
    }

    [HttpGet("runs/{runId:guid}/attachment")]
    public async Task<IActionResult> DownloadAttachment([FromRoute] Guid runId, CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        var (stream, fileName) = await agentService.OpenAttachmentStreamAsync(runId, token);
        if (stream is null)
            return NotFound();

        return File(stream, MediaTypeNames.Application.Octet, fileName ?? "attachment");
    }

    [HttpGet("tools/{toolId:int}/wasm")]
    public async Task<IActionResult> DownloadToolWasm([FromRoute] int toolId, CancellationToken token)
    {
        if (CheckSecret() is { } err) return err;
        var (stream, fileName) = await agentService.OpenToolWasmStreamAsync(toolId, token);
        if (stream is null)
            return NotFound();

        return File(stream, "application/wasm", fileName ?? "tool.wasm");
    }
}
