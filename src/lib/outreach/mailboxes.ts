import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { mailboxes, outreachCampaigns } from "./schema";
import { emailProviderForNewMailbox, testMailboxConnection } from "./mailTransport";
import { channelRules } from "@/lib/channels/rules.server";
import { mailboxHoursFromWeekly } from "./workingHours";
import type { MailboxSettingsUpdate } from "./mailboxSettings";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";

export async function listMailboxes() {
  return db.select().from(mailboxes).where(inOrg(mailboxes)).orderBy(mailboxes.createdAt);
}

export async function getMailbox(id: string) {
  const [row] = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, id))).limit(1);
  return row ?? null;
}

/**
 * Changes a mailbox's display name and/or daily limit (parsed by
 * `parseMailboxSettings`). Today's sent count is left alone, so lowering the
 * limit below it just stops the mailbox for the rest of the day. False when
 * the organization has no such mailbox.
 */
export async function updateMailboxSettings(id: string, update: MailboxSettingsUpdate): Promise<boolean> {
  const [row] = await db
    .update(mailboxes)
    .set({ ...update, updatedAt: new Date() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, id)))
    .returning({ id: mailboxes.id });
  return !!row;
}

export type ConnectMailboxResult =
  | { ok: true; mailboxId: string; status: "connected" }
  | { ok: false; error: string };

/**
 * Adds or re-tests a mailbox through its organization's provider credentials.
 * Re-tests keep the existing provider and preserve a valid Hostinger cursor.
 */
export async function connectMailbox(input: {
  emailAddress: string;
  displayName?: string | null;
  /** Undefined leaves any existing signature untouched (e.g. on a retest); pass "" to explicitly clear it. */
  signatureHtml?: string | null;
}): Promise<ConnectMailboxResult> {
  const emailAddress = input.emailAddress.trim().toLowerCase();
  if (!emailAddress || !emailAddress.includes("@")) {
    return { ok: false, error: `invalid email: "${input.emailAddress}"` };
  }

  const [existing] = await db
    .select()
    .from(mailboxes)
    .where(and(inOrg(mailboxes), eq(mailboxes.emailAddress, emailAddress)))
    .limit(1);
  if (!existing) {
    // A mailbox belongs to exactly one organization (email_address is
    // globally unique), so one already connected elsewhere cannot be added.
    const [elsewhere] = await db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(eq(mailboxes.emailAddress, emailAddress))
      .limit(1);
    if (elsewhere) return { ok: false, error: `${emailAddress} is already connected to another organization` };
  }

  const provider = existing?.provider ?? await emailProviderForNewMailbox(emailAddress);

  // A new mailbox starts from the organization's sending rules; after that its
  // own limit and hours are edited per mailbox.
  const rules = existing ? null : await channelRules("email");
  const mailboxId =
    existing?.id ??
    (
      await db
        .insert(mailboxes)
        .values({
          organizationId: currentOrganizationId(),
          emailAddress,
          provider,
          displayName: input.displayName?.trim() || null,
          signatureHtml: input.signatureHtml?.trim() || null,
          status: "connecting",
          dailySendLimit: rules!.dailySendLimit,
          workingHours: mailboxHoursFromWeekly(rules!.sendingHours),
        })
        .returning({ id: mailboxes.id })
    )[0].id;

  const test = await testMailboxConnection(emailAddress, provider);

  if (test.ok) {
    await db
      .update(mailboxes)
      .set({
        status: "connected",
        lastError: null,
        lastTestedAt: new Date(),
        lastHistoryId: provider === "hostinger" && existing?.lastHistoryId?.split(":")[0] === test.historyId?.split(":")[0]
          ? existing?.lastHistoryId ?? test.historyId
          : test.historyId,
        displayName: input.displayName?.trim() || existing?.displayName || null,
        ...(input.signatureHtml !== undefined ? { signatureHtml: input.signatureHtml?.trim() || null } : {}),
        updatedAt: new Date(),
      })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
    return { ok: true, mailboxId, status: "connected" };
  }

  await db
    .update(mailboxes)
    .set({ status: "failed", lastError: test.error, lastTestedAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
  return { ok: false, error: test.error };
}

/** Re-runs the connection test for an already-added mailbox. Leaves its signature untouched. */
export async function retestMailbox(id: string): Promise<ConnectMailboxResult> {
  const mailbox = await getMailbox(id);
  if (!mailbox) return { ok: false, error: "mailbox not found" };
  return connectMailbox({ emailAddress: mailbox.emailAddress, displayName: mailbox.displayName });
}

export async function deleteMailbox(id: string) {
  await db.transaction(async (tx) => {
    // A campaign that named this mailbox stops naming it. One left with none
    // sends nothing new until someone chooses again (its page says so); it
    // never falls back to every mailbox on its own.
    await tx
      .update(outreachCampaigns)
      .set({ mailboxIds: sql`array_remove(${outreachCampaigns.mailboxIds}, ${id}::uuid)`, updatedAt: new Date() })
      .where(and(inOrg(outreachCampaigns), sql`${id}::uuid = any(${outreachCampaigns.mailboxIds})`));
    await tx.delete(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, id)));
  });
}
