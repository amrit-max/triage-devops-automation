import { NextRequest, NextResponse } from "next/server";
import { currentUserId, resolveConnectedRun } from "@/lib/github-app";
import { githubAppMode } from "@/lib/github-app-mode";
import { AgentOrchestrator } from "@/lib/mcp/orchestrator";
import {
    notifyPipelineStarted,
    notifyTestsPassed,
    notifyTestsFailed,
    notifyPipelineError,
} from "@/lib/notifications/slack";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
    const managed = githubAppMode();
    const userId = managed ? await currentUserId() : undefined;
    if (managed && !userId) return NextResponse.json({ error: "Sign in to run the pipeline." }, { status: 401 });

    const encoder = new TextEncoder();
    
    // Create a stream
    const stream = new ReadableStream({
        async start(controller) {
            // The browser or a proxy may drop the connection mid-run. Writes after that are ignored,
            // so the pipeline still finishes and saves its results and Healer report.
            let open = true;
            const write = (chunk: string) => {
                if (!open) return;
                try {
                    controller.enqueue(encoder.encode(chunk));
                } catch {
                    open = false;
                }
            };
            const sendEvent = (event: string, data: any) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            // Browser steps can take a minute with no events; a comment line keeps proxies from closing the stream.
            const heartbeat = setInterval(() => write(": ping\n\n"), 15_000);
            const close = () => {
                clearInterval(heartbeat);
                if (!open) return;
                open = false;
                try {
                    controller.close();
                } catch {
                    // Already closed by the client.
                }
            };

            let owner = "";
            let repo = "";
            
            try {

                let body: any = {};
                try {
                    body = await request.json();
                } catch {
                    // Empty body is fine
                }
                
                const connected = userId ? await resolveConnectedRun(request, userId, body) : undefined;
                owner = connected?.owner || body.owner || process.env.SENTINELQA_DEFAULT_OWNER;
                repo = connected?.repo || body.repo || process.env.SENTINELQA_DEFAULT_REPO;
                const branch = connected?.branch || body.branch || process.env.SENTINELQA_DEFAULT_BRANCH || "main";
                const target_url = connected?.targetUrl || body.target_url || process.env.SENTINELQA_TARGET_URL;
                const github_token = managed ? undefined : body.github_token || process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
                const github_mcp_mode = body.github_mcp_mode || "npx";

                if (!owner || !repo || !target_url) {
                    sendEvent("error", { error: "Missing required fields: owner, repo, target_url (and not found in env)" });
                    close();
                    return;
                }

                // 🔔 Notify Slack
                if (!managed) void notifyPipelineStarted(owner, repo, branch, target_url);

                const orchestrator = new AgentOrchestrator({
                    owner,
                    repo,
                    branch,
                    targetUrl: target_url,
                    githubToken: github_token,
                    githubMcpMode: github_mcp_mode,
                    userId,
                    readGitHubFile: connected?.readGitHubFile,
                });

                // Run the pipeline and pass the SSE callback
                const { results } = await orchestrator.runFullPipeline((eventName, payload) => {
                    sendEvent(eventName, payload);
                });

                // 🔔 Notify Slack: test results
                if (!managed && results.failed > 0) {
                    const failedSteps = results.results
                        .filter((r) => r.status !== "passed")
                        .map((r) => ({ step: r.name, error: r.error }));
                    void notifyTestsFailed(
                        owner, repo, target_url,
                        results.passed, results.failed, results.total,
                        results.duration_ms, results.session_id, failedSteps
                    );
                } else if (!managed) {
                    void notifyTestsPassed(
                        owner, repo, target_url,
                        results.total, results.duration_ms, results.session_id
                    );
                }

                close();
            } catch (err) {
                const errorMessage = err instanceof Error ? err.message : "Internal server error";
                console.error("[API /agent/pipeline/stream] Error:", errorMessage);

                if (!managed && owner && repo) {
                    void notifyPipelineError(owner, repo, "Pipeline Execution", errorMessage);
                }

                sendEvent("error", { error: errorMessage });
                close();
            }
        }
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    });
}
