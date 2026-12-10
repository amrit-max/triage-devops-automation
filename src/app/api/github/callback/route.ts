import { NextRequest, NextResponse } from "next/server";
import { accessCookie, cookieOptions, currentUserId, githubAppConfig, readCookie, sealCookie, stateCookie } from "@/lib/github-app";
import { githubAppMode } from "@/lib/github-app-mode";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!githubAppMode()) return new NextResponse(null, { status: 404 });
  const { clientId, clientSecret, callback, origin } = githubAppConfig();
  const dashboard = new URL("/dashboard", origin);
  const failed = () => {
    dashboard.searchParams.set("github", "failed");
    const response = NextResponse.redirect(dashboard);
    response.cookies.set(stateCookie, "", cookieOptions(origin, 0));
    return response;
  };

  const userId = await currentUserId();
  const code = request.nextUrl.searchParams.get("code");
  const pending = userId && await readCookie(request, stateCookie, userId);
  if (!pending || !code || !pending.state || pending.state !== request.nextUrl.searchParams.get("state") ||
      typeof pending.verifier !== "string") return failed();

  try {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code,
        redirect_uri: callback, code_verifier: pending.verifier }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!response.ok || typeof data.access_token !== "string") return failed();

    const maxAge = Math.min(data.expires_in || 28800, 28800) - 60;
    if (!Number.isFinite(maxAge) || maxAge <= 0) return failed();
    dashboard.searchParams.set("github", "connected");
    const redirect = NextResponse.redirect(dashboard);
    redirect.cookies.set(stateCookie, "", cookieOptions(origin, 0));
    redirect.cookies.set(accessCookie, await sealCookie(accessCookie, { sub: userId, accessToken: data.access_token }, maxAge),
      cookieOptions(origin, maxAge));
    return redirect;
  } catch {
    return failed();
  }
}
