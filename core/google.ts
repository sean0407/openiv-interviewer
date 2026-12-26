// Google 登入（授權碼流程）。id_token 由伺服器直接向 Google 換來，仍檢查簽發者、對象、到期與 Email 是否驗證過。
export type Identity = { email: string; sub: string };

export function authUrl(clientId: string, redirectUri: string, state: string) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email", state, prompt: "select_account" })) url.searchParams.set(k, v);
  return url.toString();
}
export function readIdToken(token: string, clientId: string, now = Date.now()): Identity | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as Record<string, unknown>;
    if (c.iss !== "https://accounts.google.com" && c.iss !== "accounts.google.com") return null;
    if (c.aud !== clientId || typeof c.exp !== "number" || c.exp * 1000 <= now || c.email_verified !== true) return null;
    if (typeof c.email !== "string" || !c.email || typeof c.sub !== "string" || !c.sub) return null;
    return { email: c.email.trim().toLowerCase(), sub: c.sub };
  } catch {
    return null;
  }
}
export async function exchange(code: string, clientId: string, clientSecret: string, redirectUri: string) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) return null;
  const { id_token } = (await res.json()) as { id_token?: unknown };
  return typeof id_token === "string" ? readIdToken(id_token, clientId) : null;
}
