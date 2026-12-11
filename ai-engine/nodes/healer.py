from __future__ import annotations

import json
import logging
import math
import re
import time
from collections import Counter
from textwrap import dedent
from typing import Any

from graph.state import SentinelState
from llm.client import get_healer_llm, get_provider, is_real_only_mode

logger = logging.getLogger(__name__)

HEALER_SYSTEM_PROMPT = dedent(
    """
    You are a senior software debugging agent for SentinelQA.
    You will receive:
    1. Failed browser test outputs
    2. Recent code-change context
    3. Accessibility snapshots of the UI

    Output strict JSON with these keys only:
    - rca_type
    - rca_report
    - proposed_fix
    - proposed_patch
    - target_files
    - fix_branch
    - confidence_score
    - source_file
    - source_excerpt

    Rules:
    - Classify the failure into exactly one of:
      selector_mismatch, ui_regression, timing_issue, test_logic_bug, backend_error, unknown
    - confidence_score must be a float from 0.0 to 1.0
    - prefer the most likely root cause
    - identify whether this is most likely a test issue, UI regression, selector mismatch, timing issue, or backend problem
    - propose the smallest possible code or test change: change only the line(s) that cause the failure and keep all other behavior
    - when the same statement appears more than once, change only the misplaced occurrence and leave the correct one untouched
    - proposed_fix and proposed_patch must describe the same change; the patch removes only the lines the fix names
    - For an application bug, identify the actual behavior in the repository that explains the failed step.
    - Cite the exact repository path in source_file and quote one to three consecutive source lines in source_excerpt.
    - source_excerpt is plain source code copied from the file, never a diff: no leading + or - markers.
    - Preserve the quoted code exactly apart from indentation. Use empty strings when the source does not establish a cause.
    - If an action succeeded but its expected result was absent, check the handler and the resulting UI state before blaming the assertion or selector.
      Steps marked [passed] really ran in the browser: do not claim the test skipped them.
      When the repository code explains the missing result, classify it as ui_regression and patch the application code.
    - If the evidence is insufficient, say what is known and use unknown instead of inventing a code fix.
    - proposed_patch must be a minimal unified diff when you can infer a concrete file-level fix,
      with --- a/<path> and +++ b/<path> headers, @@ hunk headers, and only the changed lines plus brief context
    - if you cannot infer a safe patch, set proposed_patch to an empty string
    - fix_branch must be a short, descriptive git branch name for the fix (e.g. fix/dashboard-selectors) if a patch is proposed, or empty otherwise
    - target_files must be a JSON array of the most relevant file paths to inspect or patch
    - use the failure output, snapshots, changed files, and repo information provided
    """
).strip()


def _failed_results(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return (
        [item for item in results if item.get("status") == "failed"]
        or [item for item in results if item.get("status") == "skipped"]
    )


def _validate_input(state: SentinelState) -> list[dict[str, Any]]:
    results = state.get("test_results")
    if results is None:
        raise ValueError("state.test_results is required before healer step")
    if not isinstance(results, list):
        raise ValueError("state.test_results must be a list")
    failures = _failed_results(results)
    if not failures:
        raise ValueError("healer step requires at least one failed or skipped result")
    return failures


def _failure_context(failures: list[dict[str, Any]]) -> str:
    chunks: list[str] = []
    for idx, item in enumerate(failures[:3], start=1):
        snapshot = str(item.get("accessibility_snapshot", "")).strip()
        if len(snapshot) > 800:
            snapshot = snapshot[:800] + "...[truncated]"
        chunks.append(
            dedent(
                f"""
                Failure {idx}
                - test_step: {item.get("name", "")}
                - status: {item.get("status", "")}
                - error: {item.get("error", "")}
                - selector_or_target: {item.get("target", "unknown")}
                - browser_state_snapshot:
                {snapshot or "N/A"}
                """
            ).strip()
        )
    return "\n\n".join(chunks)


def _step_history(results: list[Any]) -> str:
    """List every executed step in order, so the Healer can see which actions succeeded before a failure."""
    lines = [
        f"- [{item.get('status', 'unknown')}] {str(item.get('name', 'Unnamed step'))[:200]}"
        for item in results[:30]
        if isinstance(item, dict)
    ]
    return "\n".join(lines) or "N/A"


def _mock_healer(state: SentinelState, failures: list[dict[str, Any]]) -> dict[str, object]:
    first = failures[0]
    step_name = str(first.get("name", "Unknown step"))
    error_text = str(first.get("error", "")).lower()
    changed_files = state.get("changed_files", [])
    primary_file = str(changed_files[0]) if changed_files else ""

    if "timed out" in error_text:
        return {
            "rca_type": "timing_issue",
            "rca_report": (
                f"The failure in '{step_name}' most likely comes from page readiness timing. "
                "The UI appears to load, but the step timed out before the expected state was confirmed."
            ),
            "proposed_fix": (
                "Increase timeouts for first-load navigation and make assertions target stable, visible text or form labels."
            ),
            "proposed_patch": (
                f"--- a/{primary_file or 'tests/e2e/generated.spec.ts'}\n"
                f"+++ b/{primary_file or 'tests/e2e/generated.spec.ts'}\n"
                "@@ -1,1 +1,1 @@\n"
                "- await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });\n"
                "+ await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 60000 });\n"
            ),
            "fix_branch": "fix/timing-timeouts",
            "target_files": [primary_file] if primary_file else [],
            "confidence_score": 0.82,
        }

    return {
        "rca_type": "test_logic_bug",
        "rca_report": (
            f"The failure in '{step_name}' most likely comes from a mismatch between the generated test plan "
            "and the actual UI state after recent changes."
        ),
        "proposed_fix": (
            "Review the failed step against the accessibility snapshot and rewrite the scenario with more explicit "
            "navigation and assertion language."
        ),
        "proposed_patch": "",
        "fix_branch": "",
        "target_files": [primary_file] if primary_file else [],
        "confidence_score": 0.68,
    }


def _parse_response(content: str, source_files: dict[str, str]) -> dict[str, object]:
    payload = _load_json_payload(content)
    rca_type = payload.get("rca_type")
    rca_report = payload.get("rca_report")
    proposed_fix = payload.get("proposed_fix")
    # Drop wrapper lines some models add around a diff, such as "*** End Patch ***".
    proposed_patch = "\n".join(
        line for line in str(payload.get("proposed_patch", "")).strip().splitlines()
        if not re.match(r"^\*\*\* .*\*\*\*$|^\*\*\* (Begin|End) Patch", line)
    ).strip()
    fix_branch = str(payload.get("fix_branch", "")).strip()
    raw_target_files = payload.get("target_files", [])
    confidence_score = float(payload["confidence_score"])
    if not math.isfinite(confidence_score) or not 0 <= confidence_score <= 1:
        raise ValueError("confidence_score must be between 0 and 1")
    if not isinstance(raw_target_files, list):
        raise ValueError("Healer response must include target_files as a JSON array")
    target_files = [str(item).strip() for item in raw_target_files if str(item).strip()]
    allowed_types = {
        "selector_mismatch",
        "ui_regression",
        "timing_issue",
        "test_logic_bug",
        "backend_error",
        "unknown",
    }
    if not isinstance(rca_type, str) or rca_type not in allowed_types:
        raise ValueError("Healer returned an unsupported rca_type")
    if not isinstance(rca_report, str) or not rca_report.strip() or not isinstance(proposed_fix, str) or not proposed_fix.strip():
        raise ValueError("Healer response must include non-empty rca_report and proposed_fix")

    source_file = payload.get("source_file", "")
    source_excerpt = payload.get("source_excerpt", "")
    if not isinstance(source_file, str) or not isinstance(source_excerpt, str):
        raise ValueError("Source evidence must be text")
    source_file, source_excerpt = source_file.strip(), source_excerpt.strip()
    if source_files and (source_file or source_excerpt or rca_type in {"ui_regression", "backend_error"}):
        source_file, source_excerpt = _resolve_evidence(source_files, source_file, source_excerpt, proposed_patch)
        rca_report = f"{rca_report.strip()}\n\nSource evidence ({source_file})\n{source_excerpt}"

    return {
        "rca_type": rca_type,
        "rca_report": rca_report.strip(),
        "proposed_fix": proposed_fix.strip(),
        "proposed_patch": proposed_patch,
        "fix_branch": fix_branch,
        "target_files": target_files,
        "confidence_score": confidence_score,
    }


def _find_block(file_lines: list[str], block: list[str]) -> int:
    for index in range(len(file_lines) - len(block) + 1):
        if file_lines[index:index + len(block)] == block:
            return index
    return -1


def _resolve_evidence(
    source_files: dict[str, str], source_file: str, source_excerpt: str, patch: str
) -> tuple[str, str]:
    """Return a verified quote of one to three consecutive lines from a provided source file.

    The model sometimes quotes a whole function or keeps diff markers in the excerpt. Such a quote
    is still checked against the file, then narrowed to the lines the patch changes.
    """
    file_name = source_file.removeprefix("a/").removeprefix("b/").lstrip("./")
    if file_name not in source_files:
        file_name = next((name for name in source_files if name.endswith("/" + file_name) or file_name.endswith("/" + name)), file_name)
    content = source_files.get(file_name)
    if content is None:
        raise ValueError(f"source_file must be one of the provided repository files: {', '.join(source_files)}")
    raw_lines = content.splitlines()
    file_lines = [line.strip() for line in raw_lines]
    def diff_lines(marker: str) -> Counter[str]:
        return Counter(
            line[1:].strip() for line in patch.splitlines()
            if line.startswith(marker) and not line.startswith(marker * 3) and line[1:].strip()
        )

    # Lines the patch deletes rather than rewrites in place; fall back to every removed line.
    removed = set((diff_lines("-") - diff_lines("+")) or diff_lines("-"))

    def pick(start: int, length: int) -> tuple[str, str]:
        if length > 3:
            changed = [i for i in range(start, start + length) if file_lines[i] in removed]
            start = max(start, min(changed[0] - 1, start + length - 3)) if changed else start
            length = 3
        return file_name, "\n".join(raw_lines[start:start + length]).strip()

    excerpt_lines = [line.strip() for line in source_excerpt.splitlines() if line.strip()]
    for candidate in (excerpt_lines, [re.sub(r"^[+\-]\s?", "", line).strip() for line in excerpt_lines]):
        candidate = [line for line in candidate if line]
        if candidate and (start := _find_block(file_lines, candidate)) != -1:
            return pick(start, len(candidate))

    # Fall back to the lines the proposed patch removes, when they exist in the file.
    for index, line in enumerate(file_lines):
        if line in removed:
            return pick(index, 1)

    raise ValueError(
        f"source_excerpt must quote one to three consecutive lines that appear verbatim in {file_name}, "
        "without diff markers"
    )


def _load_json_payload(content: str) -> dict[str, Any]:
    text = content.strip()
    if not text:
        raise ValueError("Healer returned an empty response")

    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    fenced_match = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.DOTALL | re.IGNORECASE)
    if fenced_match:
        parsed = json.loads(fenced_match.group(1))
        if isinstance(parsed, dict):
            return parsed

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and end > start:
        parsed = json.loads(text[start : end + 1])
        if isinstance(parsed, dict):
            return parsed

    raise ValueError("Healer response did not contain a valid JSON object")


def healer_node(state: SentinelState) -> dict[str, object]:
    failures = _validate_input(state)

    if state.get("force_mock"):
        return _mock_healer(state, failures)

    llm = get_healer_llm()
    provider = get_provider()
    if llm is None:
        if is_real_only_mode():
            raise RuntimeError(
                f"Healer requires a live LLM, but no API key is configured for provider '{provider}'"
            )
        return _unavailable_analysis(failures)

    code_context = state.get("code_context", "")[:12000]
    source_files = dict(re.findall(r"^### File: ([^\n]+)\n```\n(.*?)\n```", code_context, re.MULTILINE | re.DOTALL))

    user_prompt = dedent(
        f"""
        Repo: {state.get('repo_url', '')}
        Changed files: {state.get('changed_files', [])}
        Target URL: {state.get('target_url', '')}

        Recent Git Diff:
        {state.get('git_diff', 'No recent diff provided.')}

        Repository source excerpts:
        {code_context}

        Executed browser steps, in order:
        {_step_history(state.get("test_results", []))}

        Failed execution summary:
        {_failure_context(failures)}

        Return strict JSON only.
        """
    ).strip()

    messages = [
        {"role": "system", "content": HEALER_SYSTEM_PROMPT},
        {"role": "user", "content": user_prompt},
    ]
    attempts = 3 if provider == "groq" else 1
    retry_note: dict[str, str] | None = None
    for attempt in range(1, attempts + 1):
        try:
            response = llm.invoke(messages + ([retry_note] if retry_note else []))
            content = response.content if isinstance(response.content, str) else ""
            return _parse_response(content, source_files)
        except Exception as err:
            invalid_response = isinstance(err, (ValueError, TypeError, KeyError)) or (
                getattr(err, "code", None) in {"json_validate_failed", "json_validation_failed"}
            )
            rate_limited = getattr(err, "status_code", None) == 429
            logger.warning(
                "Healer attempt %d/%d failed for %s (%s: %s)",
                attempt, attempts, provider, type(err).__name__, str(err)[:300],
            )
            if not (invalid_response or rate_limited) or attempt == attempts:
                if is_real_only_mode():
                    raise RuntimeError(f"Healer could not produce a usable analysis for {provider}") from err
                return _unavailable_analysis(failures)
            if rate_limited:
                time.sleep(_retry_delay(err))
                continue
            # Replace, not accumulate, the correction so retries stay within the provider's token budget.
            retry_note = {
                "role": "user",
                "content": f"Your previous answer was rejected: {str(err)[:300]}. "
                           "Regenerate the complete JSON object with the listed fields and types. "
                           "source_excerpt must be one to three consecutive lines copied verbatim from source_file, "
                           "without diff markers. If the evidence is inconclusive, say what the browser observed.",
            }


def _retry_delay(err: Exception) -> float:
    """Seconds to wait before retrying a rate-limited request, bounded to keep the request responsive."""
    headers = getattr(getattr(err, "response", None), "headers", None) or {}
    try:
        delay = float(headers.get("retry-after", 0))
    except (TypeError, ValueError):
        delay = 0.0
    if not delay:
        match = re.search(r"try again in ([\d.]+)s", str(err))
        delay = float(match.group(1)) if match else 5.0
    return min(max(delay, 1.0), 20.0)


def _unavailable_analysis(failures: list[dict[str, Any]]) -> dict[str, object]:
    observed = [
        f"{item.get('name') or 'Unknown step'}: {str(item.get('error') or item.get('status') or 'No error details')[:500]}"
        for item in failures[:3]
    ]
    return {
        "rca_type": "unknown",
        "rca_report": "Code-based analysis is unavailable for this run.\n\nObserved test results\n" + "\n".join(observed),
        "proposed_fix": "",
        "proposed_patch": "",
        "fix_branch": "",
        "target_files": [],
        "confidence_score": 0.0,
    }
