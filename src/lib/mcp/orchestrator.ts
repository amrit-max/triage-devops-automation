import { randomUUID } from "node:crypto";
import { GitHubMCPClient } from "./github-client";
import { PlaywrightMCPClient } from "./playwright-client";
import { TestRunner } from "./test-runner";
import { sessionManager } from "./session-manager";
import { CourierAgent, CourierResult } from "./courier";
import type { FailureAnalysis } from "./ai-engine-client";
import { aiEngine } from "./ai-engine-client";
import { generateTestFiles, buildPRBody } from "./test-writer";
import {
  reportPipelineStart,
  reportTestFailure,
  reportPRCreated,
  reportIssueCreated,
  reportPipelineComplete,
} from "../notion/report-service";
import type { TestPlanInput, TestRunOutput } from "./types";

// ── Orchestrator Config ─────────────────────────────────────────────────────

export interface OrchestratorConfig {
    /** GitHub repo owner */
    owner: string;
    /** GitHub repo name */
    repo: string;
    /** Branch to watch */
    branch: string;
    /** Target URL of the deployed app to test */
    targetUrl: string;
    /** GitHub PAT */
    githubToken?: string;
    /** How to start GitHub MCP: "docker" or "npx" */
    githubMcpMode?: "docker" | "npx";
    userId?: string;
    readGitHubFile?: (path: string) => Promise<string | null>;
}

// ── Agent Orchestrator ──────────────────────────────────────────────────────

export class AgentOrchestrator {
    private config: OrchestratorConfig;
    private githubClient: GitHubMCPClient;
    private playwrightClient: PlaywrightMCPClient;

    constructor(config: OrchestratorConfig) {
        this.config = config;
        this.githubClient = new GitHubMCPClient(config.githubToken);
        this.playwrightClient = new PlaywrightMCPClient({ headless: true, allowedOrigin: config.userId ? new URL(config.targetUrl).origin : undefined });
    }

    // ── Full Pipeline ─────────────────────────────────────────────────────────

    /**
     * Run the complete pipeline:
     *   1. Connect to GitHub MCP → read repo code
     *   2. Analyze code → generate test plan
     *   3. Connect to Playwright MCP → execute tests
     *   4. Return results
     */
    async runFullPipeline(onEvent?: (event: string, payload: any) => void): Promise<{
        codeContext: string;
        testPlan: string;
        results: TestRunOutput;
        courier?: CourierResult;
        pr?: { url?: string; number?: number; files: string[] };
    }> {
        console.log("\n🚀 Starting SentinelQA Pipeline...\n");

        const sessionId = `pipeline_${randomUUID()}`;
        const ts = () => new Date().toISOString();
        const input: TestPlanInput = {
            test_plan: "",
            target_url: this.config.targetUrl,
            session_id: sessionId,
        };
        if (this.config.userId) await sessionManager.createSession(input, this.config.userId);

        const emit = (eventName: string, payload: any) => {
            if (onEvent) onEvent(eventName, payload);
        };

        // Emit pipeline started
        emit("pipeline.started", {
          session_id: sessionId, status: "started", timestamp: ts(),
        });

        // Notion: log pipeline start (fire-and-forget — never block the pipeline)
        if (!this.config.userId) reportPipelineStart(this.config.repo, sessionId).catch((e) =>
          console.warn(`[Notion] pipeline start log failed: ${(e as Error).message}`)
        );

        // ── Step 1: Read code from GitHub ───────────────────────────────────
        console.log("📦 Step 1: Reading code from GitHub...");
        emit("agent.started", {
          session_id: sessionId, agent_name: "architect", status: "started", message: "Reading repository code", timestamp: ts(),
        });
        let codeContext: string;
        let plan: Awaited<ReturnType<typeof aiEngine.generateTestPlan>>;
        try {
            codeContext = await this.readRepoCode();
            console.log(`   ✅ Got code context (${codeContext.length} chars)\n`);
            emit("agent.completed", { session_id: sessionId, agent_name: "architect", status: "completed", message: "Repository context collected", timestamp: ts() });

            // ── Step 2: Generate test plan from code ─────────────────────────
            console.log("🧠 Step 2: AI Agent generating test plan...");
            emit("agent.started", {
              session_id: sessionId, agent_name: "scripter", status: "started", message: "Generating test plan", timestamp: ts(),
            });
            plan = await aiEngine.generateTestPlan(codeContext, [], this.config.targetUrl);
        } catch (error) {
            if (this.config.userId) {
                await sessionManager.updateStatus(sessionId, "failed", "Pipeline stopped before browser testing.");
            }
            throw error;
        }
        const { test_plan: testPlan, provider } = plan;
        console.log(`   ✅ Test plan generated (${testPlan.split("\n").length} lines)\n`);
        emit("agent.completed", {
          session_id: sessionId, agent_name: "scripter", status: "completed", message: provider === "mock" ? "Using a fallback smoke plan" : `Test plan generated by ${provider}`, timestamp: ts(),
        });

        // ── Step 3: Execute tests via Playwright MCP ────────────────────────
        console.log("🎭 Step 3: Executing tests via Playwright MCP...");
        emit("agent.started", {
          session_id: sessionId, agent_name: "playwright", status: "started", message: "Running tests in browser", timestamp: ts(),
        });
        input.test_plan = testPlan;
        if (!this.config.userId) await sessionManager.createSession(input);
        await sessionManager.startPipelineTests(input);
        emit("session.status_changed", {
          session_id: sessionId, status: "running", timestamp: ts(),
        });

        const runner = new TestRunner(this.playwrightClient, Boolean(this.config.userId));
        let results: TestRunOutput;
        try {
            await this.playwrightClient.start();
            results = await runner.runTestPlan(input, (testResult) => emit("test.result", testResult));
        } catch (error) {
            await sessionManager.updateStatus(sessionId, "failed", "Browser execution failed.");
            throw error;
        } finally {
            await this.playwrightClient.stop();
        }
        emit("agent.completed", { session_id: sessionId, agent_name: "playwright", status: results.failed > 0 ? "error" : "completed", message: "Browser tests finished", timestamp: ts() });

        await sessionManager.setOutput(sessionId, results);

        console.log(`   ✅ Tests completed: ${results.passed}/${results.total} passed\n`);

        emit("session.status_changed", {
          session_id: sessionId, status: results.failed > 0 ? "failed" : "completed", timestamp: ts(),
        });

        // ── Step 4: Courier — report failures ───────────────────────────────
        let courierResult: CourierResult | undefined;
        if (results.failed > 0) {
            // Notion: log test failure summary
            const failLogs = results.results
                .filter((r) => r.status === "failed")
                .map((r) => `FAIL  ${r.name}\n      ${r.error ?? "unknown error"}`)
                .join("\n\n");
            if (!this.config.userId) reportTestFailure(
                this.config.repo,
                sessionId,
                results.failed,
                results.total,
                failLogs
            ).catch((e) =>
                console.warn(`[Notion] test failure log failed: ${(e as Error).message}`)
            );

            console.log("📨 Step 4: Courier agent reporting failures...");
            emit("agent.started", {
              session_id: sessionId, agent_name: "healer", status: "started", message: "Analyzing test failures", timestamp: ts(),
            });

            let analysis: FailureAnalysis | undefined;
            try {
                analysis = await aiEngine.analyzeFailure(
                    results.results,
                    codeContext,
                    "" // diff
                );
                if (this.config.userId) {
                    await sessionManager.saveHealerReport(
                        sessionId, this.config.userId, `${this.config.owner}/${this.config.repo}`, analysis
                    );
                }
                console.log(`   ✅ Healer: Analysis complete (confidence: ${analysis.confidence})`);
                emit("agent.completed", {
                  session_id: sessionId, agent_name: "healer", status: "completed", message: `Analyzed ${results.failed} failures`, timestamp: ts(),
                });
            } catch (healerErr) {
                console.warn(`   ⚠️  Healer failed: ${(healerErr as Error).message}`);
                emit("agent.completed", {
                  session_id: sessionId, agent_name: "healer", status: "error", message: `Analysis failed`, timestamp: ts(),
                });
            }

            if (!this.config.userId) {
                const courier = new CourierAgent(this.config.githubToken);
                try {
                    const failedTests = results.results
                        .filter((r) => r.status === "failed")
                        .map((r) => `- **${r.name}**: ${r.error ?? "unknown error"}`)
                        .join("\n");

                    let body = `### Failed Tests\n\n${failedTests}\n\n### Summary\n- Total: ${results.total}\n- Passed: ${results.passed}\n- Failed: ${results.failed}\n- Duration: ${results.duration_ms}ms`;
                    if (analysis) {
                        body += `\n\n${analysis.rca_report}\n\n### Proposed Fix\n\`\`\`\n${analysis.proposed_fix}\n\`\`\``;
                    }

                    courierResult = await courier.dispatch(
                        sessionId,
                        this.config.owner,
                        this.config.repo,
                        this.config.branch,
                        `Test failures detected (${results.failed}/${results.total})`,
                        body,
                        analysis?.confidence ?? 0.5
                    );
                    console.log(`   ✅ Courier: Created ${courierResult.type} ${courierResult.url ?? ""}\n`);
                    if (courierResult.success) {
                      const eventName = courierResult.type === "pr" ? "courier.pr_created" : "courier.issue_created";
                      emit(eventName, {
                        session_id: sessionId, type: courierResult.type, url: courierResult.url, number: courierResult.number, timestamp: ts(),
                      });
                      await sessionManager.setCourierResult(sessionId, {
                        type: courierResult.type, url: courierResult.url, number: courierResult.number,
                      });

                      // Notion: log PR or Issue creation
                      if (courierResult.type === "pr" && courierResult.url) {
                        reportPRCreated(
                          this.config.repo, sessionId,
                          courierResult.url, courierResult.number, 0.5
                        ).catch((e) =>
                          console.warn(`[Notion] PR log failed: ${(e as Error).message}`)
                        );
                      } else if (courierResult.type === "issue" && courierResult.url) {
                        reportIssueCreated(
                          this.config.repo, sessionId,
                          courierResult.url, courierResult.number
                        ).catch((e) =>
                          console.warn(`[Notion] issue log failed: ${(e as Error).message}`)
                        );
                      }
                    }
                } catch (courierErr) {
                    console.warn(`   ⚠️  Courier failed: ${(courierErr as Error).message}`);
                } finally {
                    await courier.stop();
                }
            }
        }

        // ── Step 5: Write test files & open PR ──────────────────────────────
        let prResult: { url?: string; number?: number; files: string[] } | undefined;
        if (!this.config.userId) try {
            console.log("📝 Step 5: Writing tests & opening PR...");
            emit("agent.started", {
              session_id: sessionId, agent_name: "test-writer", status: "started",
              message: "Generating Playwright test files", timestamp: ts(),
            });

            const testFiles = generateTestFiles(testPlan, this.config.targetUrl);
            const filePaths = testFiles.map((f) => f.path);
            console.log(`   Generated ${testFiles.length} files: ${filePaths.join(", ")}`);

            // Create branch and push files via GitHub MCP
            const branchName = `sentinelqa/tests-${sessionId.replace("pipeline_", "")}`;
            const prTitle = `[SentinelQA] Auto-generated E2E tests (${results.passed}/${results.total} passed)`;
            const prBody = buildPRBody(sessionId, testPlan, results, testFiles, codeContext.length);

            const ghClient = new GitHubMCPClient(this.config.githubToken);
            try {
                await ghClient.start(this.config.githubMcpMode ?? "npx");

                // Create a new branch
                const branchRes = await ghClient.createBranch(
                    this.config.owner, this.config.repo,
                    branchName, this.config.branch
                );
                if (!branchRes.success) {
                    throw new Error(`Branch creation failed: ${branchRes.error}`);
                }
                console.log(`   ✅ Created branch: ${branchName}`);

                // Push all test files in one commit
                const pushRes = await ghClient.pushFiles(
                    this.config.owner, this.config.repo, branchName,
                    testFiles.map((f) => ({ path: f.path, content: f.content })),
                    `test(e2e): auto-generated by SentinelQA pipeline\n\nSession: ${sessionId}\nTests: ${results.passed}/${results.total} passed`
                );
                if (!pushRes.success) {
                    throw new Error(`File push failed: ${pushRes.error}`);
                }
                console.log(`   ✅ Pushed ${testFiles.length} test files`);

                // Open PR
                const prRes = await ghClient.createPullRequest(
                    this.config.owner, this.config.repo,
                    prTitle, prBody, branchName, this.config.branch
                );
                if (!prRes.success) {
                    throw new Error(`PR creation failed: ${prRes.error}`);
                }

                // Extract PR data
                const prText = prRes.content?.find((c) => c.type === "text")?.text ?? "{}";
                let prUrl: string | undefined;
                let prNum: number | undefined;
                try {
                    const parsed = JSON.parse(prText);
                    prUrl = parsed.html_url ?? parsed.url;
                    prNum = parsed.number;
                } catch {
                    // Try regex fallback
                    const urlMatch = prText.match(/https:\/\/github\.com\/[^\s"]+\/pull\/\d+/);
                    if (urlMatch) prUrl = urlMatch[0];
                    const numMatch = prText.match(/"number":\s*(\d+)/);
                    if (numMatch) prNum = parseInt(numMatch[1], 10);
                }

                prResult = { url: prUrl, number: prNum, files: filePaths };
                console.log(`   ✅ Opened PR #${prNum ?? "?"}: ${prUrl ?? "(url pending)"}\n`);

                emit("courier.pr_created", {
                  session_id: sessionId, type: "pr",
                  url: prUrl, number: prNum, timestamp: ts(),
                });

                // Notion: log auto-test PR creation
                if (prUrl) {
                  reportPRCreated(
                    this.config.repo, sessionId, prUrl, prNum,
                    results.failed === 0 ? 0.95 : 0.7
                  ).catch((e) =>
                    console.warn(`[Notion] test PR log failed: ${(e as Error).message}`)
                  );
                }
            } finally {
                await ghClient.stop();
            }
        } catch (prErr) {
            console.warn(`   ⚠️  Test PR creation failed: ${(prErr as Error).message}`);
            console.warn(`   Tests were generated but could not be pushed to GitHub.`);
        }

        // Emit pipeline.completed after all work (including PR creation) is done
        emit("pipeline.completed", {
          session_id: sessionId,
          status: results.failed > 0 ? "failed" : "completed",
          results_summary: {
            total: results.total, passed: results.passed, failed: results.failed, duration_ms: results.duration_ms,
          },
          pr: prResult ? { url: prResult.url, number: prResult.number } : undefined,
          timestamp: ts(),
        });

        // Notion: log pipeline completion
        if (!this.config.userId) reportPipelineComplete(
          this.config.repo,
          sessionId,
          results.passed,
          results.total,
          results.duration_ms,
          prResult?.url
        ).catch((e) =>
          console.warn(`[Notion] pipeline complete log failed: ${(e as Error).message}`)
        );

        return { codeContext, testPlan, results, courier: courierResult, pr: prResult };
    }

    // ── Step 1: Read Code from GitHub ─────────────────────────────────────

    /**
     * Connect to GitHub MCP and read repo code.
     * Returns a summary of the repo structure and key files.
     */
    async readRepoCode(): Promise<string> {
        const { owner, repo, branch } = this.config;

        const readFile = this.config.readGitHubFile ?? (async (file: string) => {
            const result = await this.githubClient.getFileContents(owner, repo, file, branch);
            return result.success ? result.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n") || null : null;
        });
        try {
            if (!this.config.readGitHubFile) await this.githubClient.start(this.config.githubMcpMode ?? "docker");

            let context = `## Repository: ${owner}/${repo} (branch: ${branch})\n`;
            context += `## Target URL: ${this.config.targetUrl}\n\n`;
            context += `NOTE: The code below is SOURCE CODE. Extract only VISIBLE UI TEXT from JSX/HTML tags for test assertions.\n`;
            context += `DO NOT use filenames, folder names, commit SHAs, or email addresses as assertions.\n\n`;

            // Read actual UI component files — NOT README, NOT package.json
            // These are the files that contain visible text and routes
            const filesToRead = [
                // React/Vite standard
                "src/App.tsx", "src/App.jsx", "src/App.js",
                "src/main.tsx", "src/main.jsx",
                "src/routes.tsx", "src/routes.jsx", "src/router.tsx",
                "src/pages/Home.tsx", "src/pages/Home.jsx",
                "src/pages/About.tsx", "src/pages/About.jsx",
                "src/pages/Team.tsx", "src/pages/Team.jsx",
                "src/components/Navbar.tsx", "src/components/Navbar.jsx",
                "src/components/Header.tsx", "src/components/Header.jsx",
                "src/components/Footer.tsx", "src/components/Footer.jsx",
                // Next.js standard
                "src/app/page.tsx", "src/app/layout.tsx",
                "src/app/about/page.tsx", "src/app/team/page.tsx",
                "app/page.tsx", "app/layout.tsx",
                "pages/index.tsx", "pages/index.jsx",
                // Monorepo with Client/ folder
                "Client/src/App.jsx", "Client/src/App.tsx", "Client/src/App.js",
                "Client/src/main.jsx", "Client/src/main.tsx",
                "Client/src/components/Navbar.jsx", "Client/src/components/Navbar.tsx",
                "Client/src/components/Header.jsx", "Client/src/components/Header.tsx",
                "Client/src/pages/Home.jsx", "Client/src/pages/Home.tsx",
                "Client/src/pages/About.jsx", "Client/src/pages/Team.jsx",
                "Client/src/pages/History.jsx", "Client/src/pages/History.tsx",
                // frontend/ folder variant
                "frontend/src/App.jsx", "frontend/src/App.tsx",
                // index.html for Vite apps
                "index.html", "Client/index.html", "frontend/index.html",
                "app.js",
            ];

            let filesFound = 0;
            for (const file of filesToRead) {
                const fileText = await readFile(file);
                if (fileText) {
                    context += `### File: ${file}\n\`\`\`\n${fileText.substring(0, 3000)}\n\`\`\`\n\n`;
                    filesFound++;
                }
            }

            if (filesFound === 0) {
                context += `### WARNING: No frontend files found. Falling back to root listing.\n`;
                const rootText = await readFile("");
                if (rootText) context += `${rootText}\n\n`;
            }

            await this.githubClient.stop();
            return context;
        } catch (err) {
            await this.githubClient.stop();
            if (this.config.readGitHubFile) throw err;
            console.warn(`  ⚠️  GitHub MCP unavailable: ${(err as Error).message}`);
            return this.getFallbackCodeContext();
        }
    }

    /**
     * Fallback code context when GitHub MCP is not available.
     * Used during development/demos when Docker/PAT isn't set up.
     */
    private getFallbackCodeContext(): string {
        const { owner, repo } = this.config;
        return `## Repository: ${owner}/${repo} (Fallback — GitHub MCP not connected)

### Detected Application Type: Next.js 14 Web App (SentinelQA)
### Key Routes: /, /auth, /dashboard

### Landing Page (/) UI Content:
- Nav: Link "SentinelQA"
- Badge: "Agents Online"
- H1: "Autonomous Quality Engineering"
- Paragraph: "AI agents that write, heal, and observe your tests in real-time. Zero maintenance. Infinite coverage."
- Link: "Start Testing" (goes to /auth)
- Button: "Watch Demo"
- Section H2: "How It Works"
- Section H2: "Built for Autonomous QA"
- Cards: "AI Test Generation", "Self-Healing Tests", "Observability Loop"
- Section H2: "The Agent Squad"
- Agent cards: "Planner", "Writer", "Healer", "Observer"
- Section H2: "Remediation Simulator"
- Button: "Simulate Break"
- Footer: "© 2026 SentinelQA. All rights reserved."

### Auth Page (/auth) UI Content:
- Sign-in form with GitHub, Google, GitLab providers
- Email/password fields
- "Sign In" / "Sign Up" toggle

### Dashboard (/dashboard) UI Content:
- Tabs: Overview, Pipeline, Agents, Tests, Terminal, RCA, PR Tracker
- Pipeline status cards
- Test results table
`;
    }
}
