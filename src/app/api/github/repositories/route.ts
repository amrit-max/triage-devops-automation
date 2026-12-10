import { NextRequest, NextResponse } from "next/server";
import { accessCookie, connectedRepositories, currentUserId, githubAppConfig, GitHubAppError, readCookie } from "@/lib/github-app";
import { githubAppMode } from "@/lib/github-app-mode";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!githubAppMode()) return NextResponse.json({ enabled: false });
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "Sign in to TriAge." }, { status: 401 });
  try {
    const { slug } = githubAppConfig();
    const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
    const access = await readCookie(request, accessCookie, userId);
    if (typeof access?.accessToken !== "string") {
      return NextResponse.json({ enabled: true, connected: false, installUrl, repositories: [] });
    }
    try {
      const repositories = await connectedRepositories(access.accessToken);
      return NextResponse.json({ enabled: true, connected: true, installUrl, repositories });
    } catch (error) {
      if (!(error instanceof GitHubAppError) || error.status !== 401) throw error;
      return NextResponse.json({ enabled: true, connected: false, installUrl, repositories: [] });
    }
  } catch (error) {
    return NextResponse.json({ enabled: true, error: error instanceof GitHubAppError ? error.message : "Could not load GitHub repositories." },
      { status: error instanceof GitHubAppError ? error.status : 502 });
  }
}
