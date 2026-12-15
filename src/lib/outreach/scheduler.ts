/**
 * Send scheduler — Phase 2 of AgentSDR-app's two-phase send model, ported
 * from send-mails.ts's processAllMailBoxQueue() line-for-line. Each tick
 * drains at most one queued lead per connected mailbox with spare capacity
 * from outreach_mailbox_queue (the Postgres equivalent of AgentSDR-app's
 * per-mailbox Redis list), gated by the same throttle (mailbox.nextEmailTime)
 * and working-hours checks. The queue itself is built once a day by
 * buildMailboxQueues() (see buildQueue.ts) — this function does NOT pick
 * leads on its own; if the queue is empty for a mailbox, nothing sends from
 * it until the next daily build. Meant to be invoked repeatedly by an
 * external cron via /api/outreach/tick.
 */
import { and, asc, eq, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { personVariables } from "@/lib/leads/variables";
import { mailboxes, outreachLeads, outreachEmails, outreachCampaigns, outreachMailboxQueue } from "./schema";
import type { SequenceStep } from "./schema";
import { isMailboxProviderConnected, sendEmail } from "./mailTransport";
import { pollHostingerInboxes } from "./hostingerSync";
import { isSuppressed } from "./suppression";
import { isWithinWorkingHours } from "./workingHours";
import { channelRules } from "@/lib/channels/rules.server";
import { pickInRange } from "@/lib/channels/rules";
import { fillTemplate, renderEmail, unsubscribePostUrl } from "./render";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { isEmailDoNotContact, isPersonDoNotContact } from "@/lib/crm/policies";
import { mailboxHasAutoFollowUpWaiting } from "@/lib/crm/autoFollowUps";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { leadsInOrg } from "./orgScope";
import { advanceLeadAfterSend, failLead } from "./leadProgress";
import { classifySendError, MAILBOX_FAILURE_BACKOFF_MS, MAX_SEND_ATTEMPTS } from "./sendErrors";

/** When this mailbox may send again: a random gap from the organization's sending rules. */
async function randomNextSendDelay(): Promise<Date> {
  const { sendGapMinutes } = await channelRules("email");
  return new Date(Date.now() + pickInRange(sendGapMinutes) * 60 * 1000);
}

type TickResult = {
  mailboxesWithQueue: number;
  sent: number;
  skippedSuppressed: number;
  skippedThrottle: number;
  skippedOutsideHours: number;
  skippedAlreadyClaimed: number;
  failed: number;
};

/**
 * Drains one queued lead per connected mailbox that currently has a
 * non-empty queue — mirrors processAllMailBoxQueue()'s per-mailbox loop
 * exactly: for each mailbox with a queued send, check the throttle gate
 * (mailbox.nextEmailTime), check working hours, pop the front of that
 * mailbox's queue (lowest `position`), send, and set the next throttle time.
 * Does NOT pick leads itself — that's buildMailboxQueues()'s job, run once
 * daily. If a mailbox's queue is empty, this is a no-op for it until the
 * next daily build.
 */
type SendFunction = typeof sendEmail;

export async function runSchedulerTick(options: { send?: SendFunction; now?: Date } = {}): Promise<TickResult> {
  const result: TickResult = {
    mailboxesWithQueue: 0,
    sent: 0,
    skippedSuppressed: 0,
    skippedThrottle: 0,
    skippedOutsideHours: 0,
    skippedAlreadyClaimed: 0,
    failed: 0,
  };
  if (isMigrationControlPaused("emailOutbound")) {
    console.warn("[outreach/scheduler] Email outbound is paused; tick skipped");
    return result;
  }
  const now = options.now ?? new Date();
  const send = options.send ?? sendEmail;
  const blockedHostingerMailboxes = options.send ? new Set<string>() : await pollHostingerInboxes();

  // One global loop, one scope per organization: the queue rows are grouped by
  // the organization their mailbox belongs to, and each organization's portion
  // runs in its own scope so the Google check and every query below act for
  // that organization only.
  const queuedOrganizations = await db
    .selectDistinct({ organizationId: mailboxes.organizationId })
    .from(outreachMailboxQueue)
    .innerJoin(mailboxes, eq(outreachMailboxQueue.mailboxId, mailboxes.id));
  for (const { organizationId } of queuedOrganizations) {
    try {
      await runInOrganization(organizationId, () => tickOrganization(result, now, send, Boolean(options.send), blockedHostingerMailboxes));
    } catch (err) {
      console.error(`[outreach/scheduler] organization ${organizationId} tick failed:`, err);
      result.failed += 1;
    }
  }
  return result;
}

async function tickOrganization(
  result: TickResult, now: Date, send: SendFunction, injectedSender: boolean, blockedHostingerMailboxes: Set<string>,
) {
  const queuedMailboxIds = await db
    .selectDistinct({ mailboxId: outreachMailboxQueue.mailboxId })
    .from(outreachMailboxQueue)
    .innerJoin(mailboxes, eq(outreachMailboxQueue.mailboxId, mailboxes.id))
    .where(inOrg(mailboxes));
  if (queuedMailboxIds.length === 0) return;
  result.mailboxesWithQueue += queuedMailboxIds.length;

  const campaignById = new Map(
    (await db.select().from(outreachCampaigns).where(inOrg(outreachCampaigns))).map((c) => [c.id, c]),
  );

  for (const { mailboxId } of queuedMailboxIds) {
    const [mailbox] = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId))).limit(1);
    if (!mailbox || mailbox.status !== "connected") continue;
    if (!injectedSender && !(await isMailboxProviderConnected(mailbox.provider, mailbox.emailAddress))) continue;
    if (blockedHostingerMailboxes.has(mailbox.id)) continue;

    if (mailbox.nextEmailTime && mailbox.nextEmailTime > now) {
      result.skippedThrottle += 1;
      continue;
    }
    if (!isWithinWorkingHours(mailbox.workingHours, now)) {
      result.skippedOutsideHours += 1;
      continue;
    }
    // Automatic CRM follow-ups share the mailbox's day: they count toward its
    // limit, which the queue (built once a day) cannot know about.
    if (mailbox.todayEmailsSent >= mailbox.dailySendLimit) {
      result.skippedThrottle += 1;
      continue;
    }
    // A lead who replied and is owed a follow-up goes before a cold email:
    // leave this turn to the follow-up sender (src/lib/crm/autoFollowUps.ts).
    if (await mailboxHasAutoFollowUpWaiting(mailbox.emailAddress, now)) {
      result.skippedThrottle += 1;
      continue;
    }

    // Claim and remove one row atomically. SELECT-then-DELETE allowed two
    // scheduler instances to read and send the same recipient.
    const claimed = await db.execute<typeof outreachMailboxQueue.$inferSelect>(sql`
      delete from outreach_mailbox_queue
      where id = (
        select q.id
        from outreach_mailbox_queue q
        join outreach_leads l on l.id = q.lead_id
        join outreach_campaigns c on c.id = l.campaign_id
        where q.mailbox_id = ${mailboxId} and c.status = 'active'
          and c.organization_id = ${currentOrganizationId()}
        order by q.position asc
        for update of q skip locked
        limit 1
      )
      returning id, mailbox_id as "mailboxId", lead_id as "leadId", position,
                created_at as "createdAt"
    `);
    const queued = claimed[0];
    if (!queued) continue;

    const [row] = await db
      .select({ lead: outreachLeads, person: people, company: companies })
      .from(outreachLeads)
      .innerJoin(people, eq(outreachLeads.personId, people.id))
      .leftJoin(companies, eq(people.companyId, companies.id))
      .where(and(leadsInOrg(), inOrg(people), eq(outreachLeads.id, queued.leadId)))
      .limit(1);
    if (!row?.person.email) continue;
    const lead = { ...row.lead, email: row.person.email, variables: personVariables(row.person, row.company) };
    if (!["pending", "initial_sent", "in_follow_up"].includes(lead.sequenceStatus)) continue;
    // Queued while due, but its next step is not due any more: a send that
    // finished while a rebuild read the lead, or a sequence put back for
    // later. It waits for its own time instead of going out a step early.
    if (lead.sequenceStatus !== "pending" && lead.nextSendAt && lead.nextSendAt > now) continue;
    const campaign = campaignById.get(lead.campaignId);
    if (!campaign || campaign.status !== "active") continue;

    await sendNextStep(lead, campaign, mailbox, now, result, send);
  }
}

async function sendNextStep(
  lead: typeof outreachLeads.$inferSelect & { email: string; variables: Record<string, string> },
  campaign: typeof outreachCampaigns.$inferSelect,
  mailbox: typeof mailboxes.$inferSelect,
  now: Date,
  result: TickResult,
  send: SendFunction,
) {
  // Re-read at the last possible point. A campaign can be paused after the
  // daily queue was built or while this worker was processing another inbox.
  const [currentCampaign] = await db
    .select({ status: outreachCampaigns.status })
    .from(outreachCampaigns)
    .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaign.id)))
    .limit(1);
  if (currentCampaign?.status !== "active") return;
  const step: SequenceStep | undefined = campaign.sequence[lead.currentStep];
  if (!step) {
    await db
      .update(outreachLeads)
      .set({ sequenceStatus: "sequence_completed", updatedAt: now })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    return;
  }

  if (await isSuppressed(lead.email)) {
    await db
      .update(outreachLeads)
      .set({ sequenceStatus: "suppressed", updatedAt: now })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    result.skippedSuppressed += 1;
    return;
  }

  // Oldest-first — matches AgentSDR-app's send-mails.ts semantics exactly:
  // a step with its own subject sends as a fresh, unthreaded message; only
  // a blank subject inherits the last-subjected prior send's subject and
  // threads (In-Reply-To + full References chain) off it.
  const pastSentEmails = await db
    .select()
    .from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, lead.id), eq(outreachEmails.status, "sent")))
    .orderBy(asc(outreachEmails.sentAt));

  let subject = fillTemplate(step.subject, lead.variables);
  let inReplyTo: string | undefined;
  let references: string[] | undefined;
  let gmailThreadId: string | undefined;

  if (lead.replyThread) {
    // Every step is a reply on an existing thread of this mailbox (a
    // referral on the referrer's thread): its subject and thread id, replying
    // to our previous step, or to the thread's newest message for the first.
    const sentIds = pastSentEmails.map((email) => email.messageId).filter((id): id is string => Boolean(id));
    subject = lead.replyThread.subject;
    gmailThreadId = lead.replyThread.threadId;
    inReplyTo = sentIds.at(-1) ?? lead.replyThread.inReplyTo ?? undefined;
    references = [...new Set([...lead.replyThread.references, ...sentIds])];
  } else if (!subject.trim()) {
    for (let i = pastSentEmails.length - 1; i >= 0; i--) {
      if (pastSentEmails[i].subject?.trim()) {
        inReplyTo = pastSentEmails[i].messageId ?? undefined;
        references = pastSentEmails.map((e) => e.messageId ?? "").filter(Boolean);
        gmailThreadId = pastSentEmails[i].threadId ?? undefined;
        // "Re:" matches what a human reply looks like, and this genuinely is
        // one — step 1 really was delivered and the In-Reply-To/References
        // headers below back it up. Only faking "Re:" on a FIRST contact is a
        // spam signal. Guard against stacking "Re: Re:" on later steps.
        const priorSubject = pastSentEmails[i].subject!;
        subject = /^re:\s/i.test(priorSubject) ? priorSubject : `Re: ${priorSubject}`;
        break;
      }
    }
  }

  // Body goes through the shared renderer so the preview and the real send can
  // never drift — composing the steps here by hand is exactly how the HTML
  // footer ended up correct in preview but stale in sends.
  const { body, html } = renderEmail(step, lead, mailbox.signatureHtml);

  // The unique (lead, step) index is the durable provider-call claim. If a
  // worker crashes after Gmail accepts the message but before local state is
  // advanced, a later queue rebuild must not call Gmail for the same step:
  // the row stays `scheduled` and sendReconcile.ts settles it from Sent.
  const claim = { mailboxId: mailbox.id, subject, body, inReplyTo, references };
  let [emailRow] = await db
    .insert(outreachEmails)
    .values({ leadId: lead.id, stepNumber: step.stepNumber, status: "scheduled", ...claim })
    .onConflictDoNothing({ target: [outreachEmails.leadId, outreachEmails.stepNumber] })
    .returning();
  if (!emailRow) {
    // An earlier attempt that certainly never reached Gmail may be retaken,
    // atomically, while it has attempts left.
    [emailRow] = await db
      .update(outreachEmails)
      .set({ ...claim, status: "scheduled", error: null, attempts: sql`${outreachEmails.attempts} + 1`, createdAt: now })
      .where(and(
        eq(outreachEmails.leadId, lead.id),
        eq(outreachEmails.stepNumber, step.stepNumber),
        eq(outreachEmails.status, "failed"),
        lt(outreachEmails.attempts, MAX_SEND_ATTEMPTS),
      ))
      .returning();
  }
  if (!emailRow) {
    result.skippedAlreadyClaimed += 1;
    return;
  }

  // Re-check Person-global DNC after claiming and immediately before Gmail.
  // This closes the race where DNC is set while a queued send is being built.
  if (await isPersonDoNotContact(db, lead.personId)) {
    await db.update(outreachEmails).set({
      status: "failed",
      error: "Blocked by Person-global Do Not Contact policy before provider submission",
    }).where(eq(outreachEmails.id, emailRow.id));
    await db.update(outreachLeads).set({
      sequenceStatus: "suppressed",
      nextSendAt: null,
      updatedAt: now,
    }).where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    result.skippedSuppressed += 1;
    return;
  }

  // People copied or blind-copied on every step (a referral's referrer):
  // never the lead or this mailbox, never twice, and never anyone suppressed
  // or Do Not Contact.
  const taken = new Set([lead.email.toLowerCase(), mailbox.emailAddress.toLowerCase()]);
  const copies = async (addresses: readonly string[] | null) => {
    const kept: string[] = [];
    for (const address of addresses ?? []) {
      const email = address.trim().toLowerCase();
      if (!email || taken.has(email)) continue;
      taken.add(email);
      if (await isSuppressed(email) || await isEmailDoNotContact(db, email)) continue;
      kept.push(email);
    }
    return kept;
  };
  const cc = await copies(lead.ccEmails);
  const bcc = await copies(lead.bccEmails);

  let sendResult: Awaited<ReturnType<SendFunction>>;
  try {
    sendResult = await send({
      from: mailbox.emailAddress,
      fromName: mailbox.displayName,
      to: [lead.email],
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      subject,
      text: body,
      // Without an explicit html part gmail.ts falls back to `html ?? text`,
      // which ships the plain-text body as HTML — collapsing line breaks and
      // leaving every URL unclickable.
      html,
      inReplyTo,
      references,
      threadId: gmailThreadId,
      unsubscribeUrl: unsubscribePostUrl(lead.email),
      sendId: emailRow.id,
    }, mailbox.provider);
  } catch (err) {
    await recordSendFailure(err, emailRow, lead, mailbox, now);
    result.failed += 1;
    return;
  }

  // The message is out. A failure from here leaves the row `scheduled`, which
  // the reconciler finds in Sent and settles; it is never marked failed.
  await db
    .update(outreachEmails)
    .set({
      status: "sent",
      sentAt: now,
      error: null,
      gmailMessageId: sendResult.id,
      messageId: sendResult.messageId,
      threadId: sendResult.threadId,
    })
    .where(eq(outreachEmails.id, emailRow.id));

  await advanceLeadAfterSend(lead, campaign.sequence, mailbox.id, now);

  // In SQL: a CRM follow-up sent from this mailbox meanwhile counts too.
  await db
    .update(mailboxes)
    .set({ todayEmailsSent: sql`${mailboxes.todayEmailsSent} + 1`, nextEmailTime: await randomNextSendDelay() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));

  result.sent += 1;
}

/**
 * What a failed send does to the claim, the lead and the mailbox, by what the
 * failure means (sendErrors.ts). No path leaves the lead stuck: it is retried,
 * settled by the reconciler, or failed.
 */
async function recordSendFailure(
  err: unknown,
  emailRow: typeof outreachEmails.$inferSelect,
  lead: { id: string; currentStep: number },
  mailbox: typeof mailboxes.$inferSelect,
  now: Date,
) {
  const failure = classifySendError(err);
  console.error(`[outreach/scheduler] send from ${mailbox.emailAddress} failed (${failure.kind}, attempt ${emailRow.attempts}): ${failure.message}`);

  if (failure.kind === "uncertain") {
    // Gmail may have it: keep the claim `scheduled` and let the reconciler
    // look in Sent before anything is sent again.
    await db.update(outreachEmails)
      .set({ error: `Delivery uncertain, checking Sent: ${failure.message}` })
      .where(eq(outreachEmails.id, emailRow.id));
    await db.update(mailboxes)
      .set({ nextEmailTime: await randomNextSendDelay() })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
    return;
  }

  if (failure.kind === "mailbox") {
    // The mailbox cannot send at all: not the lead's attempt. The lead waits
    // for the next queue build; the mailbox rests and says why.
    await db.update(outreachEmails)
      .set({ status: "failed", error: failure.message, attempts: sql`greatest(${outreachEmails.attempts} - 1, 0)` })
      .where(eq(outreachEmails.id, emailRow.id));
    await db.update(mailboxes)
      .set({ lastError: `send failed: ${failure.message}`, nextEmailTime: new Date(now.getTime() + MAILBOX_FAILURE_BACKOFF_MS) })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
    return;
  }

  // Certainly not sent: try again later, up to MAX_SEND_ATTEMPTS.
  const exhausted = emailRow.attempts >= MAX_SEND_ATTEMPTS;
  await db.update(outreachEmails)
    .set({ status: "failed", error: exhausted ? `${failure.message} (gave up after ${emailRow.attempts} attempts)` : failure.message })
    .where(eq(outreachEmails.id, emailRow.id));
  if (exhausted) {
    await failLead(lead.id, lead.currentStep);
  } else {
    // Back of this mailbox's queue for today; the next daily build would pick
    // it up anyway.
    await db.execute(sql`
      insert into outreach_mailbox_queue (mailbox_id, lead_id, position)
      select ${mailbox.id}, ${lead.id}, coalesce(max(position), -1) + 1
      from outreach_mailbox_queue where mailbox_id = ${mailbox.id}
      on conflict (lead_id) do nothing
    `);
  }
  await db.update(mailboxes)
    .set({ nextEmailTime: await randomNextSendDelay() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
}
