from __future__ import annotations

import logging
import re
from textwrap import dedent
from urllib.parse import urlsplit

from graph.state import SentinelState
from llm.client import get_architect_llm, get_provider, is_real_only_mode

logger = logging.getLogger(__name__)
NAVIGATION_STEP = re.compile(r"^\s*\d+\.\s+Navigate\b(.*)$", re.IGNORECASE | re.MULTILINE)
NAVIGATION_PATH = re.compile(r"[ \t]+to[ \t]+(/[^/\\\s][^\\\s]*|/)[ \t]*", re.IGNORECASE)

ARCHITECT_SYSTEM_PROMPT = dedent(
    """
    You are a QA architect for SentinelQA.
    You receive SOURCE CODE files from a web application repository and a target URL where the app is deployed.
    Your job: generate E2E test scenarios that verify the DEPLOYED WEBSITE works correctly.

    CRITICAL — WHAT TO TEST:
    - You must ONLY assert text that a REAL USER would see on screen when visiting the website.
    - Extract visible text from JSX/HTML elements: <h1>, <h2>, <p>, <span>, <button>, <a>, <Link>, <title>, etc.
    - Look for React Router / Next.js routes (e.g. "/team", "/history", "/about") and test each route.
    - Look for navigation links (<Link to="/team">, <NavLink>, <a href="/about">) to discover pages.

    CRITICAL — WHAT NEVER TO TEST:
    - NEVER assert filenames like "README.md", "App.jsx", "package.json", "Navbar.tsx"
    - NEVER assert folder names like "Client", "Server", "frontend", "src"  
    - NEVER assert git commit SHAs, email addresses, or GitHub usernames
    - NEVER assert import statements, variable names, or code syntax
    - NEVER assert "docker-compose.yml" or any config file name
    - These are SOURCE CODE artifacts, NOT visible website text!

    OUTPUT FORMAT:
    - Output only scenario headings (## Scenario: ...) and numbered steps
    - Each step must start with: Navigate, Assert, Click, Type, Wait, Select, or Hover
    - For Navigate: use a path starting with one slash (e.g. / or /team).
    - Write the path as plain text without a hostname, Markdown link, or quotes.
    - For Assert: use EXACT text strings from JSX/HTML content (e.g. "Meet Our Team", not "team")
    - For Click: use the exact button/link label text (e.g. Click "Sign Up")
    - For Type: use the input's exact visible label (e.g. Type "Sample" into "Task name").
    - If the input has a label, use it instead of a placeholder, tag name, or generic description such as "input".
    - For user-facing forms, include a submission with sample input and assert the visible result after submission.
    - Reuse the current page for related checks and actions. Navigate again only when the route changes or an explicit reset is required.
    - Prefer one identifying heading and assertions about user-visible behavior. Redundant checks of labels and help text add no coverage for a workflow.
    - Generate as many scenarios as the code supports — no minimum or maximum
    - Each route/page you find should get its own scenario
    - If the code contains no usable visible text, still output a scenario that navigates to the target URL.

    Example:
    ## Scenario: Home page renders
    1. Navigate to /
    2. Assert page contains "Welcome to Our App"
    3. Click "Get Started"

    ## Scenario: Team page renders
    1. Navigate to /team
    2. Assert page contains "Meet the Team"
    """
).strip()


def _validate_input(state: SentinelState) -> None:
    if not state.get("repo_url"):
        raise ValueError("state.repo_url is required")
    changed_files = state.get("changed_files")
    if changed_files is None:
        raise ValueError("state.changed_files is required (can be an empty list)")
    if not isinstance(changed_files, list):
        raise ValueError("state.changed_files must be a list[str]")


def _mock_test_plan(state: SentinelState) -> str:
    changed = state.get("changed_files", [])
    changed_text = ", ".join(changed[:5]) if changed else "None"
    target_url = (state.get("target_url") or "http://localhost:3000").rstrip("/")
    return dedent(
        f"""
        ## Architect Test Plan (Mock)

        Repository: {state.get('repo_url')}
        Changed Files: {changed_text}

        ## Scenario: Landing page loads
        1. Navigate to {target_url}
        2. Take a snapshot of the page
        """
    ).strip()


def architect_node(state: SentinelState) -> dict[str, object]:
    _validate_input(state)

    if state.get("force_mock"):
        return {"test_plan": _mock_test_plan(state), "test_plan_provider": "mock"}

    provider = get_provider()
    llm = get_architect_llm()
    if llm is None:
        if is_real_only_mode():
            raise RuntimeError(
                f"Architect requires a live LLM, but no API key is configured for provider '{provider}'"
            )
        return {"test_plan": _mock_test_plan(state), "test_plan_provider": "mock"}

    target_url = (state.get("target_url") or "http://localhost:3000").rstrip("/")
    target_path = urlsplit(target_url).path or "/"
    code_context = state.get("code_context", "")

    user_prompt = dedent(
        f"""
        Repository: {state['repo_url']}
        Target URL: {target_url}

        Below is the SOURCE CODE of the web application. 
        Read the JSX/HTML to find VISIBLE TEXT (headings, button labels, paragraphs) and ROUTES (pages/URLs).
        
        REMEMBER: File names, folder names, git SHAs, and email addresses are NOT visible on the website.
        Only text inside JSX tags like <h1>, <p>, <button>, <Link>, <a> is visible to users.

        Source Code:
        ```
        {code_context[:12000]}
        ```

        Generate E2E test scenarios for the deployed website. Start at {target_path}.
        For each route/page you find in the code, create a compact scenario that checks its key behavior.
        Use only paths such as {target_path} or /team for Navigate steps. The runner supplies the host.
        """
    ).strip()

    try:
        messages = [
            {"role": "system", "content": ARCHITECT_SYSTEM_PROMPT},
            {"role": "user", "content": user_prompt},
        ]
        for attempt in range(2):
            response = llm.invoke(messages)
            content = response.content if isinstance(response.content, str) else ""
            navigation = NAVIGATION_STEP.findall(content)
            if navigation and all(NAVIGATION_PATH.fullmatch(step) for step in navigation):
                return {"test_plan": content, "test_plan_provider": provider}
            if attempt == 0:
                messages.append({
                    "role": "user",
                    "content": f"Regenerate the plan. Include a numbered step like '1. Navigate to {target_path}'. Use paths without hostnames for every Navigate step.",
                })
        raise ValueError("Model response lacked valid path-only navigation steps")
    except Exception as err:
        if is_real_only_mode():
            raise RuntimeError(
                f"Architect live LLM call failed for provider '{provider}': {err.__class__.__name__}"
            ) from err
        logger.warning("Architect fell back to a smoke plan after a %s response error (%s)", provider, type(err).__name__)
        return {"test_plan": _mock_test_plan(state), "test_plan_provider": "mock"}

