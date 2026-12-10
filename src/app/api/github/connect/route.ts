import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { cookieOptions, currentUserId, githubAppConfig, sealCookie, stateCookie } from "@/lib/github-app";
import { githubAppMode } from "@/lib/github-app-mode";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!githubAppMode()) return new NextResponse(null, { status: 404 });
  const { clientId, callback, origin } = githubAppConfig();
  const userId = await currentUserId();
  if (!userId) return NextResponse.redirect(new URL("/auth", origin));

  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.search = new URLSearchParams({
    client_id: clientId, redirect_uri: callback, state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const response = NextResponse.redirect(authorize);
  response.cookies.set(stateCookie, await sealCookie(stateCookie, { sub: userId, state, verifier }, 600),
    cookieOptions(origin, 600));
  return response;
}
