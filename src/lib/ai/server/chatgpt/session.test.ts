import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ChatGPTSession, redirect, resource } from "./session";

test("PKCE registration, consent, rotating refresh, organization binding and logout", async () => {
  const dir = await mkdtemp(tmpdir() + "/agentsdr-oauth-");
  const issuer = "https://auth.openai.com";
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  let params = new URLSearchParams();
  let refreshes = 0, exchanges = 0, revoked = false;
  const scope = "resource.invoke chatgpt.tokens.use.direct";
  const http = (async (url, init) => {
    assert.equal(init?.redirect, "error");
    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({ issuer, jwks_uri: issuer + "/keys", revocation_endpoint: issuer + "/revoke" });
    }
    if (url === issuer + "/keys") return Response.json({ keys: [jwk] });
    const form = init?.body as URLSearchParams;
    assert.equal(form.get("client_id"), "issued");
    if (url === issuer + "/revoke") {
      assert.equal(form.get("token"), "rotated");
      revoked = true;
      return new Response(null);
    }
    assert.equal(url, issuer + "/api/accounts/oauth/token");
    assert.equal(form.get("resource"), resource);
    if (form.get("grant_type") === "refresh_token") {
      refreshes++;
      assert.equal(form.get("refresh_token"), "initial");
      return Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600, scope });
    }
    exchanges++;
    assert.equal(form.get("redirect_uri"), redirect);
    assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), params.get("code_challenge"));
    const nonce = form.get("code") === "bad" ? "wrong" : params.get("nonce");
    const id = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256" }).setIssuer(issuer)
      .setAudience("issued").setSubject("subject").setExpirationTime("1h").sign(keys.privateKey);
    return Response.json({ id_token: id, access_token: "short", refresh_token: "initial", expires_in: 10,
      scope: params.has("prompt") ? scope : "openid" });
  }) as typeof fetch;
  try {
    const session = new ChatGPTSession("a", dir, http);
    const first = await session.begin();
    params = new URL(first.url).searchParams;
    const host = params.get("ext_agent_host_id");
    assert.match(host!, /^urn:uuid:/);
    assert.equal(params.get("client_id"), "dynamic_agent_client");
    assert.equal(params.get("code_challenge_method"), "S256");
    const query = new URLSearchParams({ client_id: "issued", code: "valid", state: "wrong" });
    await assert.rejects(first.finish(query), /state/);
    assert.equal(exchanges, 0);
    query.set("state", first.state);
    assert.equal(await first.finish(query), false);
    assert.equal((await stat(dir + "/account.json")).mode & 0o777, 0o600);
    await assert.rejects(session.access(), /Enable/);
    await assert.rejects(new ChatGPTSession("b", dir, http).access(), /another organization/);
    const consent = await session.begin(true);
    params = new URL(consent.url).searchParams;
    assert.equal(params.get("ext_agent_host_id"), host);
    assert.equal(params.get("client_id"), "issued");
    assert.equal(params.get("prompt"), "consent");
    query.set("state", consent.state);
    query.set("client_id", "other");
    await assert.rejects(consent.finish(query), /registration/);
    query.delete("client_id");
    query.set("code", "bad");
    await assert.rejects(consent.finish(query), /identity/);
    query.set("code", "valid");
    assert.equal(await consent.finish(query), true);
    const second = new ChatGPTSession("a", dir, http);
    assert.deepEqual(await Promise.all([session.access(), second.access()]), ["fresh", "fresh"]);
    assert.equal(refreshes, 1);
    assert.equal(await second.logout(), true);
    assert.ok(revoked);
    await assert.rejects(session.access(), /Sign in/);
    assert.equal(new URL((await session.begin()).url).searchParams.get("client_id"), "issued");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
