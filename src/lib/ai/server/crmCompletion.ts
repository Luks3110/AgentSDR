import "server-only";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { completeWithChatGPT } from "./chatgpt/completion";
import { completeStructuredWithOpenRouter, type StructuredCompletionInput } from "./structuredCompletion";

export async function completeCrmText(
  input: StructuredCompletionInput,
  config: Record<string, string | undefined> = process.env,
  providers = { chatgpt: completeWithChatGPT, openrouter: completeStructuredWithOpenRouter },
) {
  const provider = config.CRM_AI_PROVIDER ?? "openrouter";
  if (provider === "openrouter") return providers.openrouter(input);
  if (provider !== "chatgpt") throw new Error("Invalid CRM_AI_PROVIDER");
  const organization = currentOrganizationId();
  if (organization !== config.CHATGPT_ORG_ID) throw new Error("ChatGPT is not configured for this organization");
  const model = config.CHATGPT_MODEL?.trim();
  if (!model) throw new Error("Set CHATGPT_MODEL from the ChatGPT model list");
  if (input.plugins?.length || (input.requestedModel &&
    (input.requestedModel.provider !== provider || input.requestedModel.modelId !== model))) {
    throw new Error("Unsupported ChatGPT provider, model or plugin");
  }
  return providers.chatgpt(input, organization, model);
}
