<div align="center">

# 🚀 TriAge - Autonomous Quality Engineering

**Bridging the gap between Testing and SRE with Agentic AI**

[![Next.js](https://img.shields.io/badge/Next.js-14-black?style=for-the-badge&logo=next.js)](https://nextjs.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.100+-009688?style=for-the-badge&logo=fastapi)](https://fastapi.tiangolo.com/)
[![LangGraph](https://img.shields.io/badge/LangGraph-AI-FF9900?style=for-the-badge)](https://python.langchain.com/docs/langgraph)
[![Playwright](https://img.shields.io/badge/Playwright-MCP-2EAD33?style=for-the-badge&logo=playwright)](https://playwright.dev/)

*An autonomous AI system that uses Agentic AI, LLMs, and Playwright MCP to plan, execute, monitor, and self-heal software tests independently.*

</div>

<hr />

## 📖 Table of Contents
- [About The Project](#-about-the-project)
- [The Problem Space](#-the-problem-space)
- [Multi-Agent Architecture](#-multi-agent-architecture)
- [Key Features](#-key-features)
- [Tech Stack](#-tech-stack)
- [Getting Started](#-getting-started)
- [Usage & API](#-usage--api)
- [Project Structure](#-project-structure)
- [Competitive Landscape](#-competitive-landscape)

---

## 📖 About The Project

**TriAge** acts as a **quality gate before production**. Instead of just reacting to production incidents, TriAge automatically triggers during staging or canary deployments to dynamically ensure code quality.

```text
Code Push → CI Builds → Deploy to STAGING
                              ↓
                    TriAge kicks in:
                    1. AI writes E2E tests for changed code
                    2. Runs tests against staging
                    3. Checks ALL log sources (metrics, traces)
                    4. Passes → ✅ Green light to production
                    5. Fails → ❌ Blocks deployment + Generates PR Fix!
```

---

## ⚡ The Problem Space

Modern engineering teams face a compounding "Automation Debt" crisis:
- **Flaky/Broken Tests**: 40-60% of E2E tests break after UI changes, costing hours of manual maintenance.
- **Blind Deployments**: Teams ship code without full confidence; post-deploy monitoring is reactive.
- **Siloed Tooling**: Playwright, Prometheus, GitHub, and Slack exist in isolation without a unified reasoning layer.
- **MTTR Bottleneck**: Mean Time to Recovery averages 4-6 hours, primarily spent in diagnosis.

TriAge eliminates this debt by introducing a self-healing, intelligent automation loop.

---

## 🧠 Multi-Agent Architecture

TriAge utilizes **LangGraph** for stateful, graph-based multi-agent orchestration, employing a Supervisor + Specialist pattern.

```mermaid
graph TD
    A["AI Orchestration Layer<br/>(Supervisor/Router)"] --> B["The Architect<br/>(Planner Agent)"]
    A --> C["The Scripter<br/>(Playwright MCP Agent)"]
    A --> D["The Watchdog<br/>(SRE Agent)"]
    A --> E["The Healer<br/>(Debugger Agent)"]
    A --> F["The Courier<br/>(Integrator Agent)"]

    B -->|Test Plans| C
    C -->|Test Results| D
    D -->|Failure Analysis| E
    E -->|Fix + Confidence| A
    A -->|Notify| F
```

### 🤖 Agent Responsibilities

| Agent | Role | MCP Server |
|---|---|---|
| **The Architect** | Analyzes codebase/requirements → generates test plans | GitHub MCP |
| **The Scripter** | Converts plans → executable Playwright scripts, runs them | Playwright MCP |
| **The Watchdog** | Monitors observability stack, detects anomalies post-deploy | Prometheus/Grafana/Datadog MCP |
| **The Healer** | Performs RCA on failures, generates code fixes | GitHub/Playwright MCP |
| **The Courier** | Creates PRs, files issues, sends Slack notifications | GitHub/Slack MCP |

---

## ✨ Key Features

- **Model Context Protocol (MCP):** Connects AI directly to GitHub, Playwright, Prometheus, and Slack via standardized bridges ("USB-C for AI").
- **Language Agnostic Fixing:** Tests are executed via Playwright's accessibility tree, but fixes are generated in the application's native language.
- **GitAgent Autonomous Remediation Framework:** Integrated **GitAgent** within the Healer node for isolated, sandboxed code debugging. It streams logs asynchronously via WebSockets to the Next.js UI, offering an interactive human-in-the-loop approval gate for all patches before deployment.
- **Self-Healing Observability Loop:** If a deployment spikes error rates, TriAge correlates traces, finds the offending commit, and creates a fix PR automatically!

---

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js 14 (App Router), React 18, Tailwind CSS, Framer Motion, Three.js |
| **Backend & AI Engine** | Python, FastAPI, LangGraph |
| **Database & Auth** | MongoDB Atlas, Auth.js (NextAuth) |
| **LLMs** | Google Gemini 1.5 Pro / Anthropic Claude 3.5 |
| **Integrations** | Model Context Protocol (GitHub, Playwright, Prometheus, Slack) |

---

## 🚀 Getting Started

Follow these steps to set up the project locally.

### 1. Clone & Install

```bash
git clone https://github.com/ChandanMeher4/TriAge.git
cd TriAge
npm install
```

### 2. Configure Environment

Create a `.env` file in the project root:

```env
# NextAuth
NEXTAUTH_URL=http://localhost:3000
NEXTAUTH_SECRET=<generate_secret_here>

# MongoDB Atlas
MONGODB_URI=mongodb+srv://<user>:<password>@cluster.mongodb.net/<dbname>

# GitHub OAuth (for dashboard login)
GITHUB_ID=<your_oauth_app_client_id>
GITHUB_SECRET=<your_oauth_app_client_secret>

# GitHub MCP — Personal Access Token (repo read scope)
GITHUB_PERSONAL_ACCESS_TOKEN=your_github_personal_access_token_here

# Choose your LLM Provider
LLM_PROVIDER=gemini
GEMINI_API_KEY=your_gemini_api_key_here
# OR ANTHROPIC_API_KEY=your_anthropic_api_key_here

# Triage Agent Config
SENTINELQA_DEFAULT_OWNER=<github-org-or-username>
SENTINELQA_DEFAULT_REPO=<repo-name>
SENTINELQA_DEFAULT_BRANCH=main
SENTINELQA_TARGET_URL=http://localhost:3000
```

### 3. Start the MCP Server

The GitHub MCP server must be running for the Architect agent to read repository code.
```bash
export GITHUB_PERSONAL_ACCESS_TOKEN=your_github_personal_access_token_here
npx @modelcontextprotocol/server-github
```

### 4. Start the Application

Open a **new terminal** and run the Next.js Dashboard:
```bash
npm run dev
```

Open another terminal and start the AI engine:
```bash
./start.sh
```

Visit **[http://localhost:3000](http://localhost:3000)**

### 5. (Optional) Set Up Notion Integration

TriAge automatically creates a Notion page every time an agent takes action.
1. Go to **Notion Integrations** and get a Token.
2. Create a Database with columns: `Name`, `Repo`, `Agent`, `Event`, `Confidence`, `PR Link`, `Status`.
3. Add the ID to `NOTION_DATABASE_ID`.

---

## 💻 Usage & API

With the servers running, you can trigger the pipeline directly from the **Dashboard** via the **"Run Pipeline"** button.

Alternatively, trigger via the API:

```bash
curl -X POST http://localhost:3000/api/agent/pipeline/stream \
  -H "Content-Type: application/json" \
  -d '{
    "owner": "YourOrg",
    "repo": "YourRepo",
    "branch": "main",
    "target_url": "http://localhost:3000"
  }'
```

---

## 📂 Project Structure

```text
TriAge/
├── src/
│   ├── app/              ← Next.js App Router (Dashboard, API Routes, Auth)
│   ├── lib/              ← MongoDB, MCP clients, LangGraph core orchestrator
│   └── components/       ← React UI components
├── ai-engine/            ← Python FastAPI backend
│   ├── sentinel/agents/  ← Architect, Watchdog, Healer logic
│   └── server.py         ← FastAPI Orchestration endpoints
├── docs/                 ← Architecture diagrams & research
└── start.sh              ← Startup script
```

---

## 📊 Competitive Landscape

Why choose TriAge over existing tools? Existing solutions address testing **OR** monitoring, but none close the loop with automatic remediation.

| Capability | Existing Tools (Mabl, Applitools, etc.) | TriAge |
|---|---|---|
| Test Generation & Execution | ✅ | ✅ |
| Self-Healing Tests | ✅ | ✅ |
| **Infra Monitoring Loop** | ❌ | ✅ *(Prometheus/Datadog MCP)* |
| **Root Cause Analysis (RCA)** | ❌ | ✅ *(Healer Agent)* |
| **Code Auto-Remediation** | ❌ | ✅ *(Fix PR Generation)* |

---

<div align="center">
Made by Amrit Mohan
</div>
