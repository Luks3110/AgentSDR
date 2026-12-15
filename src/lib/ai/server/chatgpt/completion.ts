import "server-only";
import OpenAI from "openai";
import type { StructuredCompletionInput, StructuredCompletionResult } from "../structuredCompletion";
import { ChatGPTSession, resource } from "./session";

export async function completeWithChatGPT(
  input: StructuredCompletionInput,
  organization: string,
  model: string,
  session: Pick<ChatGPTSession, "access"> = new ChatGPTSession(organization),
  http: typeof fetch = fetch,
): Promise<StructuredCompletionResult> {
  const request = {
    model, store: false, stream: true as const,
    instructions: input.systemPrompt.replaceAll("through the structured result function", "as a JSON object")
      + "\nReturn only JSON matching this schema. No Markdown or tools.\n" + JSON.stringify(input.jsonSchema),
    input: [{ role: "user" as const, content: input.userPrompt }],
  };
  const client = new OpenAI({
    apiKey: await session.access(), baseURL: resource, maxRetries: 0, timeout: input.timeoutMs,
    organization: null, project: null, fetch: http, logLevel: "off", fetchOptions: { redirect: "error" },
  });
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  let text = "";
  let usage: StructuredCompletionResult["usage"] | undefined;
  try {
    const stream = await client.responses.create(request, { signal });
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") text += event.delta;
      if (event.type === "response.completed") {
        usage = { inputTokens: event.response.usage?.input_tokens, outputTokens: event.response.usage?.output_tokens };
        break;
      }
      if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error"
        || event.type === "response.refusal.delta") throw new Error();
    }
  } catch (error) {
    signal.throwIfAborted();
    const status = error instanceof OpenAI.APIError ? error.status : undefined;
    throw new Error("ChatGPT plan request failed" + (status ? " (HTTP " + status + ")" : ""));
  }
  if (!usage) throw new Error("ChatGPT stream ended without response.completed");
  let output: unknown;
  try { output = JSON.parse(text); } catch { throw new Error("Invalid ChatGPT JSON"); }
  if (!output || Array.isArray(output) || typeof output !== "object") throw new Error("Expected ChatGPT JSON object");
  input.accept?.(text);
  return { provider: "chatgpt", model, request, response: { output }, text, usage, attempts: 1 };
}
