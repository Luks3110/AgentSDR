import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const issuer = "https://auth.openai.com";
export const resource = "https://api.openai.com/v1";
export const redirect = "http://127.0.0.1:1455/auth/callback";
const direct = "chatgpt.tokens.use.direct";
const dynamic = "dynamic_agent_client";
const random = () => randomBytes(32).toString("base64url");
const required = z.string().min(1);
const grant = z.object({
  access_token: required,
  refresh_token: required,
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  id_token: required.optional(),
});
const registration = z.object({
  client: required, subject: required, organization: required,
  tokens: z.object({
    access: required, refresh: required, id: required,
    expires: z.number(), scopes: z.array(z.string()),
  }).optional(),
});
const stateSchema = z.object({ host: required, account: registration.optional() });
type State = z.infer<typeof stateSchema>;

export class ChatGPTSession {
  constructor(
    private organization: string,
    private dir = "/var/lib/agentsdr-chatgpt",
    private http: typeof fetch = fetch,
  ) {
    if (!organization.trim()) throw new Error("Set CHATGPT_ORG_ID first");
  }

  // CLI and Next workers share this volume. Never race a rotating refresh token.
  private async locked<T>(run: (state: State) => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lock = this.dir + "/lock";
    for (let i = 0; ; i++) {
      try { await mkdir(lock); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || i >= 200) throw error;
        await delay(100);
      }
    }
    try {
      const raw = await readFile(this.dir + "/account.json", "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const state: State = raw === null ? { host: "urn:uuid:" + randomUUID() }
        : stateSchema.parse(JSON.parse(raw));
      if (state.account && state.account.organization !== this.organization) {
        throw new Error("ChatGPT registration belongs to another organization");
      }
      if (raw === null) await this.save(state);
      return await run(state);
    } finally { await rmdir(lock); }
  }

  private async save(state: State) {
    const temp = this.dir + "/" + randomUUID();
    await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(temp, this.dir + "/account.json");
  }

  private async request(url: string, form?: Record<string, string>) {
    const response = await this.http(url, {
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
      signal: AbortSignal.timeout(15_000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw new Error("ChatGPT authorization failed (" + response.status + "). Sign in again.");
    return response;
  }

  private async discovery() {
    const config = await (await this.request(issuer + "/.well-known/openid-configuration")).json();
    const endpoint = required.refine(value => new URL(value).origin === issuer);
    return z.object({ issuer: z.literal(issuer), jwks_uri: endpoint, revocation_endpoint: endpoint.optional() }).parse(config);
  }

  private async exchange(client: string, fields: Record<string, string>) {
    const response = await this.request(issuer + "/api/accounts/oauth/token", {
      client_id: client, resource, ...fields,
    });
    return grant.parse(await response.json());
  }

  async begin(consent = false) {
    const { host, account } = await this.locked(async state => state);
    const state = random(), nonce = random(), verifier = random();
    const params = new URLSearchParams({
      client_id: account?.client ?? dynamic, ext_agent_host_id: host,
      ...(!account && { agent_name_hint: "AgentSDR" }),
      ...(account?.tokens && { id_token_hint: account.tokens.id }),
      ...(consent && { prompt: "consent" }),
      response_type: "code", redirect_uri: redirect, resource, state, nonce,
      scope: "openid profile email offline_access resource.invoke " + direct,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    return {
      url: issuer + "/api/accounts/authorize?" + params,
      state,
      finish: async (query: URLSearchParams) => {
        if (query.get("state") !== state || query.has("error")) throw new Error("ChatGPT sign-in declined or invalid state");
        const client = query.get("client_id") ?? account?.client;
        const code = query.get("code");
        if (!client || !code || client === dynamic || (account && client !== account.client)) {
          throw new Error("Invalid ChatGPT registration");
        }
        const result = await this.exchange(client, {
          grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect,
        });
        const id = required.parse(result.id_token);
        const { jwks_uri } = await this.discovery();
        const keys = createLocalJWKSet(await (await this.request(jwks_uri)).json());
        const { payload } = await jwtVerify(id, keys, {
          issuer, audience: client, requiredClaims: ["exp", "sub", "nonce"], algorithms: ["RS256"],
        });
        if (payload.nonce !== nonce || !payload.sub || (account && account.subject !== payload.sub)) {
          throw new Error("ChatGPT identity mismatch");
        }
        const scopes = result.scope?.split(/\s+/) ?? [];
        await this.locked(async current => {
          if (current.host !== host || current.account?.client !== account?.client) throw new Error("Registration changed");
          current.account = {
            client, subject: payload.sub!, organization: this.organization,
            tokens: { access: result.access_token, refresh: result.refresh_token, id, scopes,
              expires: Date.now() + result.expires_in * 1000 },
          };
          await this.save(current);
        });
        return scopes.includes(direct);
      },
    };
  }

  async access() {
    return this.locked(async state => {
      const account = state.account;
      const tokens = account?.tokens;
      if (!account || !tokens) throw new Error("Sign in with ChatGPT first");
      if (!tokens.scopes.includes(direct)) throw new Error("Enable ChatGPT plan usage");
      if (tokens.expires <= Date.now() + 60_000) {
        const grant = await this.exchange(account.client, {
          grant_type: "refresh_token", refresh_token: tokens.refresh,
        });
        tokens.access = grant.access_token;
        tokens.refresh = grant.refresh_token;
        tokens.expires = Date.now() + grant.expires_in * 1000;
        tokens.scopes = grant.scope?.split(/\s+/) ?? tokens.scopes;
        await this.save(state);
        if (!tokens.scopes.includes(direct)) throw new Error("Enable ChatGPT plan usage");
      }
      return tokens.access;
    });
  }

  async logout() {
    return this.locked(async state => {
      const account = state.account;
      if (!account?.tokens) return true;
      let revoked = false;
      for (const wait of [0, 1000]) {
        await delay(wait);
        try {
          const { revocation_endpoint } = await this.discovery();
          if (!revocation_endpoint) break;
          const response = await this.request(revocation_endpoint, {
            token: account.tokens.refresh, token_type_hint: "refresh_token", client_id: account.client,
          });
          revoked = response.status === 200;
          break;
        } catch { /* Always remove local tokens, even when offline. */ }
      }
      delete account.tokens;
      await this.save(state);
      return revoked;
    });
  }
}
