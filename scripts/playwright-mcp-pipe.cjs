const { createConnection } = require("@playwright/mcp");
const { chromium } = require("playwright");
const { StdioServerTransport } = require("playwright-core/lib/mcpBundle");

async function main() {
  const allowedOrigin = new URL(process.argv[2]).origin;
  let browserPromise;
  const server = await createConnection({
    browser: { isolated: true },
    network: { allowedOrigins: [allowedOrigin] },
    timeouts: { navigation: 55_000, action: 60_000 },
  }, async () => {
    // Match Playwright's direct headless launch, which uses a pipe for CDP.
    browserPromise ??= chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH || undefined,
    });
    const browser = await browserPromise;
    return browser.newContext({ serviceWorkers: "block" });
  });

  const shutdown = async () => {
    await server.close().catch(() => {});
    const browser = await browserPromise?.catch(() => undefined);
    await browser?.close().catch(() => {});
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
