import { NextResponse } from "next/server";

import { githubAppMode } from "@/lib/github-app-mode";

export const dynamic = "force-dynamic";

export async function GET() {
    if (githubAppMode()) return NextResponse.json({ githubAppEnabled: true });
    return NextResponse.json({
        owner: process.env.SENTINELQA_DEFAULT_OWNER?.trim() || "",
        repo: process.env.SENTINELQA_DEFAULT_REPO?.trim() || "",
        branch: process.env.SENTINELQA_DEFAULT_BRANCH?.trim() || "main",
        targetUrl: process.env.SENTINELQA_TARGET_URL?.trim() || "",
        githubConfigured: Boolean(process.env.GITHUB_PERSONAL_ACCESS_TOKEN?.trim() || process.env.GITHUB_PAT?.trim()),
        aiEngine: process.env.AI_ENGINE_URL?.trim() || "",
    });
}
