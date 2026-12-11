# TriAge

TriAge is a web QA dashboard. It reads GitHub repository context, generates browser test plans, runs them with Playwright, and shows the results and failure analysis. The landing page includes a standalone simulator.

## Live demo

- [TriAge dashboard](https://p01--triage-devops-automation--9rxbs958tyg4.code.run/) — sign in and run tests.
- [Release Checklist demo app](https://lucent-sprite-f1a6eb.netlify.app/) — the website TriAge tests.

## Start locally on Windows

Use Node.js 20, Python 3.12, and an accessible MongoDB instance. If Docker Desktop is running, `docker compose up -d mongodb` starts the project's local database. You can also use an existing MongoDB instance or Atlas.

From the repository root in PowerShell:

```powershell
npm ci
npx playwright install chromium
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Copy the example only on first setup. Paste the generated value into `NEXTAUTH_SECRET` in `.env`, and set `MONGODB_URI` to your database URI. The example points to the local Compose database. Set `GITHUB_PERSONAL_ACCESS_TOKEN` if you want the pipeline to fetch GitHub context. Email and password sign-in works without OAuth credentials.

To run the Python service, open a second PowerShell window:

```powershell
cd ai-engine
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
$env:HOST = "127.0.0.1"
.\.venv\Scripts\python.exe server.py
```

The engine defaults to port 8000. Set the LLM provider and corresponding key in `ai-engine/.env` for live model calls. Groq, OpenAI, Anthropic, and Gemini are supported. Check [engine health](http://127.0.0.1:8000/health) or open [the engine's API docs](http://127.0.0.1:8000/docs). To use the web app's built-in mock planning mode, clear `AI_ENGINE_URL` in the root `.env` and skip the Python service. Mock plans open the target URL and take an accessibility snapshot.

If the Playwright browser download is unavailable and Chrome is already installed, set `PLAYWRIGHT_MCP_EXECUTABLE_PATH` to the full path to `chrome.exe` in the PowerShell window that starts Next.js.

Back in the repository root, start the app:

```powershell
npm run dev
```

Open [TriAge](http://localhost:3000). For a production-style local run, use `npm run build` followed by `npm start`.

## Use the dashboard

1. Open [the sign-in page](http://localhost:3000/auth), create an account, and sign in. You can also try the simulator on the landing page without signing in.
2. In [the dashboard](http://localhost:3000/dashboard), select **Run Pipeline**. Enter the owner, repository, branch, and URL of a test application you control. The browser runner must be able to reach that URL.
3. Watch the test progress and review the results. The MCP and Notion diagnostic pages are linked from the dashboard. Optional integrations use `SLACK_WEBHOOK_URL`, or `NOTION_TOKEN` and `NOTION_DATABASE_ID`, in the root `.env`.

Use a read-only GitHub token when you only need repository context. Existing issue and pull request features require write permissions.

## Docker Compose

Configure the root `.env`, then run `docker compose up --build`. Open the app on [port 3000](http://localhost:3000) and the engine health endpoint on [port 5000](http://localhost:5000/health). Compose points the app to the bundled MongoDB and Python services. To use Groq, set `LLM_PROVIDER=groq`, `GROQ_MODEL=openai/gpt-oss-20b`, and `GROQ_API_KEY` in the root `.env`. On a hosted deployment, configure the key as a secret on the Python service. Use `docker compose down` to stop the services.

If port 3000 is in use, set `TRIAGE_PORT=3001` in the root `.env` and open [port 3001](http://localhost:3001).

## Host TriAge with Connect GitHub

Register one GitHub App for your hosted TriAge instance. Install it on the repositories you want to test. TriAge sign-in is separate from GitHub App authorization, so users can sign in with email and password and then connect GitHub.

1. In GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Set **Homepage URL** to your public TriAge URL, **Callback URL** to `https://triage.example.com/api/github/callback`, and **Setup URL** to `https://triage.example.com/api/github/connect`.
3. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL. Leave **Expire user authorization tokens** enabled. Disable the webhook unless you configure a separate receiver.
4. Grant **Contents: Read-only** and **Metadata: Read-only**. Choose **Any account** if other users or organizations should install it. Keep **Only on this account** for an internal installation.
5. Generate a client secret and a private key on the GitHub App settings page. Configure the following on the hosted Next.js service.

```env
TRIAGE_GITHUB_APP_MODE=true
NEXTAUTH_URL=https://triage.example.com
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=your-triage-app
GITHUB_APP_CLIENT_ID=your-app-client-id
GITHUB_APP_CLIENT_SECRET=your-app-client-secret
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
GITHUB_APP_TARGETS='{"your-org/your-repo":"https://staging.example.com/"}'
```

Use your host’s secret settings for the client secret and PEM key. Set `NEXTAUTH_SECRET`, `MONGODB_URI`, and `AI_ENGINE_URL` on the web service. For the included Compose file, use `NEXTAUTH_URL_OVERRIDE` for the public URL. Set `GROQ_API_KEY` on the Python service.

As the administrator, add each repository’s approved HTTPS staging URL to `GITHUB_APP_TARGETS`. Keep the Python service and MongoDB private. Restrict the browser worker’s network access so page redirects and subrequests cannot reach private infrastructure or cloud metadata. The browser’s origin option alone does not enforce that network boundary. Repository excerpts and test results used for failure analysis are sent to the configured model provider.

In **Run Pipeline**, click **Connect GitHub**, install TriAge on the selected repositories, and authorize the connection. Use **Authorize existing installation** when the app is already installed or the browser authorization has expired. Select a repo and branch. The approved target appears automatically. GitHub App mode supports read-only repository access and browser testing. The legacy shared-token and PR-writing endpoints are disabled in this mode.

## Repository layout

- `src/app` contains the Next.js pages and API routes.
- `src/lib` contains authentication, browser and GitHub integrations, and reporting.
- `ai-engine` contains the FastAPI service, LangGraph workflow, and Python verification CLI.
- `scripts` contains MCP diagnostic and demonstration scripts.

See the [AI engine notes](ai-engine/README.md) and [Slack integration guide](docs/SLACK_INTEGRATION.md) for more detail.
