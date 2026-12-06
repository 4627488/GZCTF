using System.Diagnostics.CodeAnalysis;
using GZCTF.Hubs.Clients;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace GZCTF.Hubs;

[Authorize]
[ExcludeFromCodeCoverage]
public class AgentHub(AppDbContext dbContext, UserManager<UserInfo> userManager) : Hub<IAgentClient>
{
    public static string RunGroup(Guid runId) => $"AgentRun_{runId}";

    public async Task<bool> JoinRun(Guid runId)
    {
        var user = Context.User is not null ? await userManager.GetUserAsync(Context.User) : null;
        if (user is null)
            return false;

        var run = await dbContext.AgentRuns
            .AsNoTracking()
            .Where(r => r.Id == runId)
            .Select(r => new { r.Id, r.ParticipationId })
            .FirstOrDefaultAsync();

        if (run is null)
            return false;

        var isMonitor = user.Role >= Role.Monitor;
        if (!isMonitor)
        {
            var isMember = await dbContext.UserParticipations
                .AsNoTracking()
                .AnyAsync(up => up.ParticipationId == run.ParticipationId && up.UserId == user.Id);

            if (!isMember)
                return false;
        }

        await Groups.AddToGroupAsync(Context.ConnectionId, RunGroup(runId));
        return true;
    }

    public Task LeaveRun(Guid runId) =>
        Groups.RemoveFromGroupAsync(Context.ConnectionId, RunGroup(runId));
}
