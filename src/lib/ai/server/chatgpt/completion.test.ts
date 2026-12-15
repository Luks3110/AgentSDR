import assert from "node:assert/strict";
import { test } from "node:test";
import { runInOrganization } from "@/lib/tenancy/scope";
import { completeCrmText } from "../crmCompletion";
import { completeWithChatGPT } from "./completion";

const input = {
  systemPrompt: "Classify", userPrompt: "Hello", timeoutMs: 5000, maxOutputTokens: 100,
  jsonSchema: { type: "object" }, schemaName: "crm_reply_classification",
};
const session = { access: async () => "fixture" };
const stream = (terminal: string, delta = '{"ok":true}') => (async (url, init) => {
  assert.equal(String(url), "https://api.openai.com/v1/responses");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
  const body = JSON.parse(String(init?.body));
  assert.equal(body.model, "selected");
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.input[0].content, "Hello");
  const events: unknown[] = [{ type: "response.output_text.delta", delta }];
  if (terminal) events.push({ type: terminal, response: { usage: { input_tokens: 9, output_tokens: 4 } } });
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}) as typeof fetch;

test("Responses requires completed JSON and applies CRM validation", async () => {
  const complete = (event: string, text?: string) =>
    completeWithChatGPT(input, "a", "selected", session, stream(event, text));
  const result = await complete("response.completed");
  assert.equal(result.provider, "chatgpt");
  assert.equal(result.text, '{"ok":true}');
  assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 4 });
  assert.ok(!JSON.stringify(result).includes("fixture"));
  await assert.rejects(complete(""), /without response.completed/);
  for (const event of ["response.failed", "response.incomplete", "error", "response.refusal.delta"]) {
    await assert.rejects(complete(event), /request failed/);
  }
  await assert.rejects(complete("response.completed", "{"), /Invalid ChatGPT JSON/);
  await assert.rejects(completeWithChatGPT({ ...input, accept() { throw new Error("schema"); } },
    "a", "selected", session, stream("response.completed")), /schema/);
});

test("CRM defaults to OpenRouter and rejects unscoped, cross-org or conflicting plan requests without fallback", async () => {
  const config = { CRM_AI_PROVIDER: "chatgpt", CHATGPT_ORG_ID: "a", CHATGPT_MODEL: "selected" };
  const calls: string[] = [];
  const providers = {
    openrouter: async () => { calls.push("router"); throw new Error("default"); },
    chatgpt: async (_: unknown, org: string, model: string) => {
      calls.push(org + "/" + model);
      throw new Error("plan failure");
    },
  };
  await assert.rejects(completeCrmText(input, {}, providers), /default/);
  await assert.rejects(completeCrmText(input, config, providers), /scope/);
  await assert.rejects(runInOrganization("b", () => completeCrmText(input, config, providers)), /organization/);
  await runInOrganization("a", async () => {
    await assert.rejects(completeCrmText({ ...input, plugins: [{ id: "web" }] }, config, providers), /Unsupported/);
    await assert.rejects(completeCrmText(input, { ...config, CHATGPT_MODEL: "" }, providers), /CHATGPT_MODEL/);
    await assert.rejects(completeCrmText(input, config, providers), /plan failure/);
  });
  assert.deepEqual(calls, ["router", "a/selected"]);
});
