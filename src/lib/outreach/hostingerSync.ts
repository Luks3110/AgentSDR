import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { runInOrganization } from "@/lib/tenancy/scope";
import { syncMailboxInbox } from "./gmailSync";
import { mailboxes } from "./schema";

const syncing = new Set<string>();

/** Poll private installations without a public webhook and hold campaign sends
 * while a mailbox has unprocessed replies or its inbox cannot be read. */
export async function pollHostingerInboxes(): Promise<Set<string>> {
  const accounts = await db.select({ id: mailboxes.id, organizationId: mailboxes.organizationId })
    .from(mailboxes).where(and(eq(mailboxes.provider, "hostinger"), eq(mailboxes.status, "connected")));
  const blocked = new Set<string>();
  for (const { id, organizationId } of accounts) {
    if (syncing.has(id)) {
      blocked.add(id);
      continue;
    }
    syncing.add(id);
    try {
      const result = await runInOrganization(organizationId, () => syncMailboxInbox(id));
      if (result.blocked) blocked.add(id);
    } catch {
      blocked.add(id);
      console.warn(`[outreach/hostinger] inbox sync failed for mailbox ${id}`);
    } finally {
      syncing.delete(id);
    }
  }
  return blocked;
}
