import "server-only";
import { createHmac, createPrivateKey, createSign } from "node:crypto";
import { getServerSession } from "next-auth";
import { decode, encode } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";

export const stateCookie = "triage-github-state";
export const accessCookie = "triage-github-access";

export class GitHubAppError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function githubAppConfig() {
  const { GITHUB_APP_ID: appId, GITHUB_APP_SLUG: slug, GITHUB_APP_CLIENT_ID: clientId,
    GITHUB_APP_CLIENT_SECRET: clientSecret, GITHUB_APP_PRIVATE_KEY: key, NEXTAUTH_URL: base } = process.env;
  if (!appId || !slug || !clientId || !clientSecret || !key || !base || !process.env.NEXTAUTH_SECRET) {
    throw new GitHubAppError("GitHub App configuration is incomplete.", 503);
  }
  const origin = new URL(base).origin;
  return { appId, slug, clientId, clientSecret, key, origin,
    callback: new URL("/api/github/callback", origin).href };
}

export async function currentUserId() {
  const session = await getServerSession(authOptions);
  return (session?.user as { id?: string } | undefined)?.id;
}

function cookieSecret(name: string) {
  return createHmac("sha256", process.env.NEXTAUTH_SECRET || "").update(name).digest("hex");
}

export function sealCookie(name: string, token: Record<string, string>, maxAge: number) {
  return encode({ secret: cookieSecret(name), token, maxAge });
}

export async function readCookie(request: NextRequest, name: string, userId: string) {
  const token = request.cookies.get(name)?.value;
  if (!token) return null;
  const data = await decode({ secret: cookieSecret(name), token }).catch(() => null);
  return data?.sub === userId ? data : null;
}

export function cookieOptions(origin: string, maxAge: number) {
  return { httpOnly: true, secure: origin.startsWith("https:"), sameSite: "lax" as const,
    path: "/api", maxAge };
}

export async function githubRequest<T>(path: string, token: string, body?: object): Promise<T> {
  const response = await fetch("https://api.github.com" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new GitHubAppError(
      response.status === 401 ? "Reconnect your GitHub account." : "GitHub could not authorize or complete the request.",
      response.status === 401 ? 401 : response.status === 404 ? 404 : response.status === 403 ? 403 : 502,
    );
  }
  return response.json();
}

async function listPages<T>(path: string, key: string, token: string): Promise<T[]> {
  const entries: T[] = [];
  for (let page = 1; ; page++) {
    const data = await githubRequest<Record<string, T[]>>(`${path}?per_page=100&page=${page}`, token);
    const items = data[key];
    entries.push(...items);
    if (items.length < 100) return entries;
  }
}

type GitHubRepository = {
  id: number;
  full_name: string;
  name: string;
  default_branch: string;
  owner: { login: string };
};

async function installationRepositories(token: string, installationId: number) {
  return listPages<GitHubRepository>(`/user/installations/${installationId}/repositories`, "repositories", token);
}

export function configuredTarget(fullName: string) {
  const targets = JSON.parse(process.env.GITHUB_APP_TARGETS || "{}") as Record<string, unknown>;
  const entry = Object.entries(targets).find(([name]) => name.toLowerCase() === fullName.toLowerCase())?.[1];
  if (typeof entry !== "string") return null;
  const url = new URL(entry);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new GitHubAppError("The configured repository target must be an HTTPS URL.", 503);
  }
  return url.href;
}

export async function connectedRepositories(token: string) {
  const installations = await listPages<{ id: number }>("/user/installations", "installations", token);
  const groups = await Promise.all(installations.map(async ({ id }) =>
    (await installationRepositories(token, id)).map((repo) => ({
      id: repo.id, installationId: id, name: repo.full_name,
      branch: repo.default_branch, targetUrl: configuredTarget(repo.full_name),
    })),
  ));
  return groups.flat().sort((a, b) => a.name.localeCompare(b.name));
}

function githubAppSigningKey(value: string) {
  const normalized = value.trim().replace(/^(['"])([\s\S]*)\1$/, "$2").replace(/\\r\\n|\\n/g, "\n").trim();
  const pem = normalized.match(/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\s*([\w+/=\s]+?)\s*-----END \1-----$/);
  if (pem) {
    const [, label, body] = pem;
    const lines = body.replace(/\s/g, "").match(/.{1,64}/g) || [];
    try {
      const key = createPrivateKey(["-----BEGIN " + label + "-----", ...lines, "-----END " + label + "-----"].join("\n"));
      if (key.asymmetricKeyType === "rsa") return key;
    } catch {
      // Report the configuration issue without including key material.
    }
  }
  throw new GitHubAppError(
    "GITHUB_APP_PRIVATE_KEY must contain the full RSA private key downloaded from GitHub, including the BEGIN and END lines.",
    503,
  );
}

async function installationToken(installationId: number, repositoryId: number) {
  const { appId, key } = githubAppConfig();
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: appId })}`;
  const signature = createSign("RSA-SHA256").update(payload).sign(githubAppSigningKey(key), "base64url");
  const result = await githubRequest<{ token: string }>(
    `/app/installations/${installationId}/access_tokens`,
    `${payload}.${signature}`,
    { repository_ids: [repositoryId], permissions: { contents: "read" } },
  );
  return result.token;
}

export async function resolveConnectedRun(request: NextRequest, userId: string, body: {
  installation_id?: unknown; repository_id?: unknown; branch?: unknown;
}) {
  const { installation_id: installationId, repository_id: repositoryId } = body;
  if (typeof installationId !== "number" || !Number.isSafeInteger(installationId) || installationId <= 0 ||
      typeof repositoryId !== "number" || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    throw new GitHubAppError("Select a connected GitHub repository.", 400);
  }
  const access = await readCookie(request, accessCookie, userId);
  if (typeof access?.accessToken !== "string") throw new GitHubAppError("Connect GitHub or renew your connection.", 401);
  const repo = (await installationRepositories(access.accessToken, installationId)).find(({ id }) => id === repositoryId);
  if (!repo) throw new GitHubAppError("You do not have access to that repository.", 403);
  const targetUrl = configuredTarget(repo.full_name);
  if (!targetUrl) throw new GitHubAppError("Ask your TriAge administrator to approve a test URL for this repository.", 403);
  const branch = typeof body.branch === "string" && body.branch.trim() ? body.branch.trim() : repo.default_branch;
  const token = await installationToken(installationId, repositoryId);
  const repoPath = `/repos/${encodeURIComponent(repo.owner.login)}/${encodeURIComponent(repo.name)}`;
  const ref = await githubRequest<{ commit: { sha: string } }>(
    `${repoPath}/branches/${encodeURIComponent(branch)}`, token,
  );
  const readGitHubFile = async (path: string): Promise<string | null> => {
    try {
      const content = await githubRequest<{ content?: string; encoding?: string } | unknown[]>(
        `${repoPath}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref.commit.sha)}`,
        token,
      );
      if (Array.isArray(content)) return JSON.stringify(content.map((entry: any) => entry.path), null, 2);
      return content.encoding === "base64" && content.content
        ? Buffer.from(content.content, "base64").toString("utf8")
        : null;
    } catch (error) {
      if (error instanceof GitHubAppError && error.status === 404) return null;
      throw error;
    }
  };
  return { owner: repo.owner.login, repo: repo.name, branch, targetUrl, readGitHubFile, userId };
}
