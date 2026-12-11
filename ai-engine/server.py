"""
FastAPI server for SentinelQA AI Engine.

Exposes the Architect and Healer nodes as HTTP endpoints.
"""

import os
from typing import Any

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from graph.state import SentinelState
from llm.client import get_provider, get_provider_key
from nodes.architect import architect_node
from nodes.healer import healer_node

load_dotenv()

app = FastAPI(
    title="SentinelQA AI Engine",
    version="1.0.0",
    description="LangGraph-powered test generation and analysis service",
)

# ── Request/Response Models ─────────────────────────────────────────────────


class GenerateTestPlanRequest(BaseModel):
    code_context: str
    changed_files: list[str]
    target_url: str
    repo_url: str | None = None
    branch: str | None = "main"
    commit_sha: str | None = None


class GenerateTestPlanResponse(BaseModel):
    test_plan: str
    provider: str


class AnalyzeFailureRequest(BaseModel):
    test_results: list[dict[str, Any]]
    code_context: str
    diff: str


class AnalyzeFailureResponse(BaseModel):
    rca_report: str
    proposed_fix: str
    confidence: float


# ── Endpoints ───────────────────────────────────────────────────────────────


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    try:
        provider = get_provider()
        llm_available = bool(get_provider_key(provider))
    except ValueError:
        provider = os.getenv("LLM_PROVIDER", "")
        llm_available = False

    return {
        "status": "healthy",
        "service": "sentinelqa-ai-engine",
        "version": "1.0.0",
        "llm_provider": provider,
        "llm_available": llm_available,
    }


@app.post("/generate-test-plan", response_model=GenerateTestPlanResponse)
def generate_test_plan(request: GenerateTestPlanRequest):
    """
    Generate a test plan using the Architect agent.
    
    Runs the LangGraph Architect node with the provided code context.
    Falls back to mock mode if no LLM API key is configured.
    """
    try:
        # Build state from request
        initial_state: SentinelState = {
            "trigger_type": "api",
            "repo_url": request.repo_url or "unknown",
            "branch": request.branch or "main",
            "commit_sha": request.commit_sha or "unknown",
            "changed_files": request.changed_files,
            "code_context": request.code_context,
            "target_url": request.target_url,
        }

        result = architect_node(initial_state)

        test_plan = result.get("test_plan", "")
        if not test_plan:
            raise HTTPException(
                status_code=500, detail="Architect returned an empty test plan"
            )

        return GenerateTestPlanResponse(
            test_plan=test_plan,
            provider=result["test_plan_provider"],
        )

    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Test-plan generation failed: {e}")


@app.post("/analyze-failure", response_model=AnalyzeFailureResponse)
def analyze_failure(request: AnalyzeFailureRequest):
    """
    Analyze test failures and propose fixes (Healer agent).
    """
    try:
        state: SentinelState = {
            "test_results": request.test_results,
            "code_context": request.code_context,
            "git_diff": request.diff,
            "repo_url": "unknown",
        }

        result = healer_node(state)
        proposed_fix = str(result.get("proposed_fix", "")).strip()
        patch = str(result.get("proposed_patch", "")).strip()
        if proposed_fix and patch:
            proposed_fix = f"{proposed_fix}\n\nCode change:\n{patch}"

        return AnalyzeFailureResponse(
            rca_report=str(result.get("rca_report", "Failed to generate RCA")),
            proposed_fix=proposed_fix,
            confidence=float(result.get("confidence_score", 0.5)),
        )
    except Exception as e:
        failed_count = sum(1 for r in request.test_results if r.get("status") == "failed")
        return AnalyzeFailureResponse(
            rca_report=f"## Error Generating RCA\n\n{failed_count} tests failed. Healer agent encountered an error: {e}",
            proposed_fix="// Please check the AI Engine logs for more details.",
            confidence=0.5,
        )


# ── Server Entry Point ──────────────────────────────────────────────────────

if __name__ == "__main__":
    port = int(os.getenv("PORT", "8000"))
    host = os.getenv("HOST", "0.0.0.0")

    print(f"Starting SentinelQA AI Engine on {host}:{port}")
    print(f"   LLM Provider: {os.getenv('LLM_PROVIDER', 'openai')}")
    print(f"   Docs: http://{host}:{port}/docs")

    uvicorn.run(
        app,
        host=host,
        port=port,
        log_level="info",
    )
