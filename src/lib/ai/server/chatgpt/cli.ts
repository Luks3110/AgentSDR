import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ChatGPTSession, redirect, resource } from "./session";

async function main() {
  const session = new ChatGPTSession(process.env.CHATGPT_ORG_ID ?? "");
  const command = process.argv[2];
  if (command === "logout") {
    console.log(await session.logout() ? "Signed out." : "Signed out locally. Confirm revocation in ChatGPT Settings.");
    return;
  }
  if (command === "models") {
    const response = await fetch(resource + "/models", {
      headers: { authorization: "Bearer " + await session.access() },
      redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error("Catalog unavailable");
    const catalog = z.object({ models: z.array(z.object({
      slug: z.string(), display_name: z.string(), visibility: z.string(),
    })) }).parse(await response.json());
    for (const model of catalog.models) {
      if (model.visibility === "list") console.log(model.slug, model.display_name);
    }
    return;
  }
  if (command !== "login" && command !== "consent") throw new Error("Unknown command");
  const pending = await session.begin(command === "consent");
  const callback = new URL(redirect);
  const start = "/" + randomUUID();
  let used = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/plain");
    if (req.method !== "GET" || req.headers.host !== callback.host || used) return res.writeHead(400).end();
    if (req.url === start) return res.writeHead(302, { location: pending.url }).end();
    const url = new URL(req.url ?? "/", callback.origin);
    if (url.pathname !== callback.pathname || url.searchParams.get("state") !== pending.state) {
      return res.writeHead(400).end();
    }
    used = true;
    clearTimeout(timer);
    try {
      const enabled = await pending.finish(url.searchParams);
      const message = enabled ? "ChatGPT plan enabled." : "Signed in without plan access. Run consent to enable it.";
      console.log(message);
      res.end(message);
    } catch {
      console.error("Authorization declined or failed. Run login again.");
      process.exitCode = 1;
      res.writeHead(400).end("Sign-in failed. Return to your terminal.");
    } finally { server.close(); }
  });
  const timer = setTimeout(() => {
    server.close();
    console.error("Sign-in timed out.");
    process.exitCode = 1;
  }, 300_000);
  server.listen(1455, process.env.CHATGPT_DOCKER === "1" ? "0.0.0.0" : "127.0.0.1", () => {
    console.log("Continue with ChatGPT", callback.origin + start);
  });
}

main().catch(() => {
  console.error("ChatGPT command failed. Check CHATGPT_ORG_ID, volume access and login. Commands: login, consent, models, logout.");
  process.exitCode = 1;
});
