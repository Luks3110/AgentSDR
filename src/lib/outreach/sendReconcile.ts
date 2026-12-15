/**
 * Settles campaign sends that never got a result: an outreach_emails row left
 * `scheduled` because the process died mid-send (a deploy), the connection
 * dropped after the request went out ("uncertain", sendErrors.ts), or the
 * bookkeeping after a successful send failed.
 *
 * Gmail's Sent folder is the truth. Found there: the row becomes `sent` and the
 * lead moves on, exactly as if the tick had finished. Not there: it never went
 * out, so the row becomes `failed` and the lead is tried again (or fails after
 * MAX_SEND_ATTEMPTS). If Sent cannot be read for SETTLE_GIVE_UP_MS, the lead
 * fails rather than risk sending twice.
 *
 * Run from the outreach tick loop (internalScheduler.ts) every few minutes.
 * Every write is conditional on the row still being `scheduled`, so two runs
 * (a rolling deploy) settle a row once.
 */
import { and, asc, eq, lt } from "drizzle-orm";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { mailboxes, outreachCampaigns, outreachEmails, outreachLeads } from "./schema";
import { leadsInOrg } from "./orgScope";
import { isMailboxProviderConnected, findSentMessage } from "./mailTransport";
import { advanceLeadAfterSend, failLead } from "./leadProgress";
import { errorMessage, MAX_SEND_ATTEMPTS } from "./sendErrors";

/** A send takes seconds; Gmail's search index takes a little longer. */
export const SETTLE_AFTER_MS = 15 * 60 * 1000;
/** After this long without being able to read Sent, stop waiting. */
export const SETTLE_GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const BATCH = 50;

export type ReconcileResult = { checked: number; foundSent: number; notSent: number; gaveUp: number; errors: number };

type Unsettled = { emailId: string; organizationId: string };

export async function reconcileUnsettledSends(options: { now?: Date; find?: typeof findSentMessage } = {}): Promise<ReconcileResult> {
  const result: ReconcileResult = { checked: 0, foundSent: 0, notSent: 0, gaveUp: 0, errors: 0 };
  if (isMigrationControlPaused("emailOutbound")) return result;
  const now = options.now ?? new Date();
  const find = options.find ?? findSentMessage;

  // Worker read across organizations; each row is then settled inside the
  // organization its campaign belongs to.
  const rows: Unsettled[] = await db
    .select({ emailId: outreachEmails.id, organizationId: outreachCampaigns.organizationId })
    .from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachEmails.leadId, outreachLeads.id))
    .innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .where(and(eq(outreachEmails.status, "scheduled"), lt(outreachEmails.createdAt, new Date(now.getTime() - SETTLE_AFTER_MS))))
    .orderBy(asc(outreachEmails.createdAt))
    .limit(BATCH);

  for (const row of rows) {
    result.checked += 1;
    try {
      await runInOrganization(row.organizationId, async () => {
        await settle(row.emailId, now, find, result);
      });
    } catch (err) {
      result.errors += 1;
      console.error(`[outreach/reconcile] email ${row.emailId} could not be settled:`, err);
    }
  }
  return result;
}

async function settle(
  emailId: string,
  now: Date,
  find: typeof findSentMessage,
  result: ReconcileResult,
) {
  const [row] = await db
    .select({ email: outreachEmails, lead: outreachLeads, campaign: outreachCampaigns, to: people.email })
    .from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachEmails.leadId, outreachLeads.id))
    .innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .innerJoin(people, eq(outreachLeads.personId, people.id))
    .where(and(leadsInOrg(), inOrg(people), eq(outreachEmails.id, emailId)))
    .limit(1);
  if (!row || row.email.status !== "scheduled") return;
  const { email, lead, campaign } = row;
  const claimedAt = email.createdAt ?? now;
  // Only a lead still on this row's step moves; one that moved on is just recorded.
  const onThisStep = campaign.sequence[lead.currentStep]?.stepNumber === email.stepNumber;

  const [mailbox] = email.mailboxId
    ? await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, email.mailboxId))).limit(1)
    : [];

  let found: Awaited<ReturnType<typeof findSentMessage>> = null;
  let unreadable: string | null = null;
  if (!mailbox || !row.to) unreadable = "its mailbox or recipient is gone";
  else if (!(await isMailboxProviderConnected(mailbox.provider, mailbox.emailAddress))) unreadable = "Mailbox provider is disconnected";
  else {
    try {
      found = await find(mailbox.emailAddress, { to: row.to, subject: email.subject, sendId: email.id, after: claimedAt }, mailbox.provider);
    } catch (err) {
      unreadable = errorMessage(err);
    }
  }

  if (unreadable !== null) {
    if (now.getTime() - claimedAt.getTime() < SETTLE_GIVE_UP_MS) return; // try again next run
    const [settled] = await db.update(outreachEmails)
      .set({ status: "failed", attempts: MAX_SEND_ATTEMPTS, error: `Delivery could not be confirmed (${unreadable}); not sent again to avoid a duplicate` })
      .where(and(eq(outreachEmails.id, email.id), eq(outreachEmails.status, "scheduled")))
      .returning({ id: outreachEmails.id });
    if (settled && onThisStep) await failLead(lead.id, lead.currentStep);
    if (settled) result.gaveUp += 1;
    return;
  }

  if (found) {
    const sentAt = found.sentAt ?? claimedAt;
    const [settled] = await db.update(outreachEmails)
      .set({
        status: "sent",
        sentAt,
        error: null,
        gmailMessageId: found.id,
        messageId: found.messageId,
        threadId: found.threadId,
      })
      .where(and(eq(outreachEmails.id, email.id), eq(outreachEmails.status, "scheduled")))
      .returning({ id: outreachEmails.id });
    if (settled && onThisStep && mailbox) await advanceLeadAfterSend(lead, campaign.sequence, mailbox.id, sentAt);
    if (settled) result.foundSent += 1;
    return;
  }

  // Not in Sent: it never went out. Retry while attempts remain.
  const exhausted = email.attempts >= MAX_SEND_ATTEMPTS;
  const [settled] = await db.update(outreachEmails)
    .set({ status: "failed", error: exhausted ? `Not found in Sent (gave up after ${email.attempts} attempts)` : "Not found in Sent; will be sent again" })
    .where(and(eq(outreachEmails.id, email.id), eq(outreachEmails.status, "scheduled")))
    .returning({ id: outreachEmails.id });
  if (settled && exhausted && onThisStep) await failLead(lead.id, lead.currentStep);
  if (settled) result.notSent += 1;
}
