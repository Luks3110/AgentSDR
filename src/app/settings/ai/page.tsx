import ByokSettingsClient from "@/components/ai/ByokSettingsClient";
import { PlatformConnection } from "@/components/settings/PlatformConnection";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";
import { listPlatformStatus } from "@/lib/platform/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "AI provider" };
export const dynamic = "force-dynamic";

export default async function AiSettingsPage() {
  const ctx = await requirePageOrgContext();
  const statuses = await runInOrganization(ctx.organizationId, () => listPlatformStatus());
  const chatgpt = process.env.CRM_AI_PROVIDER === "chatgpt";
  const description = chatgpt
    ? ctx.organizationId === process.env.CHATGPT_ORG_ID
      ? "CRM reply classification and drafts use the server’s ChatGPT plan when authorized. OpenRouter settings apply to other features."
      : "CRM reply classification and drafts are unavailable for this organization. OpenRouter settings apply to other features."
    : "Configure OpenRouter models, prompts and tracing.";
  return (
    <SettingsPage title="AI provider" description={description}>
      <ByokSettingsClient>
        <section className="flex flex-col gap-3 pt-4">
          <div>
            <h3 className="text-label-md text-text-strong-950">Prompts and tracing (Langfuse)</h3>
            <p className="mt-1 max-w-2xl text-paragraph-sm text-text-sub-600">
              Optional, and saved on its own. Connect a Langfuse project to edit the AI&apos;s prompts there and trace OpenRouter requests. Without it, AI features use the prompts built into AgentSDR and nothing is traced.
            </p>
          </div>
          <PlatformConnection platformKey="langfuse" status={statuses.find((status) => status.key === "langfuse") ?? null} />
        </section>
        <section className="flex flex-col gap-3 pt-4">
          <div>
            <h3 className="text-label-md text-text-strong-950">Voice agent (ElevenLabs)</h3>
            <p className="mt-1 max-w-2xl text-paragraph-sm text-text-sub-600">
              Optional. Connect ElevenLabs to try its phone agent beside Gemini on an AI campaign (Compare voices). AgentSDR sets up the agent in your ElevenLabs account itself.
            </p>
          </div>
          <PlatformConnection platformKey="elevenlabs" status={statuses.find((status) => status.key === "elevenlabs") ?? null} />
        </section>
      </ByokSettingsClient>
    </SettingsPage>
  );
}
