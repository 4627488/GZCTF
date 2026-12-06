using GZCTF.Models.Request.Agent;

namespace GZCTF.Hubs.Clients;

public interface IAgentClient
{
    Task ReceiveTraceEvent(AgentTraceEventModel evt);
    Task ReceiveRunStatus(AgentRunSummaryModel run);
}
