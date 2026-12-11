import { NextRequest, NextResponse } from "next/server";
import { githubAppMode } from "@/lib/github-app-mode";

export function middleware(request: NextRequest) {
  if (!githubAppMode()) return NextResponse.next();
  const path = request.nextUrl.pathname;
  // Hosted runs enter through the authenticated stream. Legacy diagnostics
  // and write endpoints use shared deployment credentials.
  if (path.startsWith("/api/auth/") || path.startsWith("/api/github/") ||
      path === "/api/agent/pipeline/stream" || path === "/api/agent/config" ||
      (path === "/api/agent/pipeline/rca" && request.method === "GET") ||
      path === "/api/agent/status" || path.startsWith("/api/agent/sessions/")) {
    return NextResponse.next();
  }
  return NextResponse.json({ error: "This endpoint is unavailable in GitHub App mode." }, { status: 404 });
}

export const config = { matcher: "/api/:path*" };
