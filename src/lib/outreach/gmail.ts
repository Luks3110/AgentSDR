/**
 * Gmail send/sync via our service account's domain-wide delegation — same
 * mechanism as AgentSDR-app's src/server/email/send-mails.ts: the service
 * account impersonates a mailbox (the `subject` claim) that a Workspace
 * admin has already authorized for our client ID, so no per-mailbox OAuth
 * consent or password is needed.
 */
import { google } from "googleapis";
import { encode } from "js-base64";
import { requirePlatformCredentials } from "@/lib/platform/credentials";
import { googleServiceAccount } from "@/lib/platform/clients";
import type { EmailAddress } from "@/lib/email/recipients";
import { parseAddressHeader } from "./addressHeader";
import { EmailSendError } from "./sendErrors";

import { buildRawEmailMessage, SEND_ID_HEADER, type SendEmailParams, type SendEmailResult } from "./mailMessage";
export { buildRawEmailMessage, SEND_ID_HEADER, type SendEmailParams, type SendEmailResult } from "./mailMessage";

async function jwtFor(subject: string, scopes: string[]) {
  const key = googleServiceAccount(await requirePlatformCredentials("google"));
  return new google.auth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes,
    subject,
  });
}

export type MailboxConnectionTest =
  | { ok: true; profileEmail: string; historyId: string | null }
  | { ok: false; error: string };

/**
 * Verifies the service account can impersonate this mailbox by fetching its
 * Gmail profile — the cheapest read-only call that proves delegation is
 * actually authorized for this address, without sending anything.
 */
export async function testMailboxConnection(emailAddress: string): Promise<MailboxConnectionTest> {
  try {
    const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmail = google.gmail({ version: "v1", auth });
    const profile = await gmail.users.getProfile({ userId: "me" });
    return {
      ok: true,
      profileEmail: profile.data.emailAddress ?? emailAddress,
      historyId: profile.data.historyId ?? null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Sends one email as `from`, returning Gmail's id/threadId and the RFC822
 * Message-Id (for threading later sends).
 *
 * `threadId` (if passed) is Gmail's own thread grouping — pass the prior
 * message's threadId when you want this send to land in the same Gmail
 * conversation. In-Reply-To/References headers alone are NOT reliable for
 * this on programmatic sends: verified live (2026-08-05) that Gmail can
 * assign a fresh threadId to a message with fully correct In-Reply-To/
 * References headers if it wasn't sent as part of a genuine two-party
 * reply exchange. Gmail's users.messages.send requestBody.threadId is the
 * documented, reliable way to force same-thread grouping for API sends.
 */
export async function sendEmail(params: SendEmailParams): Promise<SendEmailResult> {
  const { from, threadId } = params;

  // Each phase fails differently for the caller (sendErrors.ts): before the
  // send request nothing can have reached Gmail; during it, maybe.
  let encoded: string;
  try {
    const mimeMessage = await buildRawEmailMessage(params);
    encoded = encode(mimeMessage.toString()).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  } catch (err) {
    throw new EmailSendError("prepare", err);
  }

  let auth: Awaited<ReturnType<typeof jwtFor>>;
  try {
    auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.send"]);
    // Sign in now rather than inside the send request, so a token failure
    // (DNS, delegation refused) is known to have sent nothing.
    await auth.authorize();
  } catch (err) {
    throw new EmailSendError("auth", err);
  }
  const gmail = google.gmail({ version: "v1", auth });

  let res: { data: { id?: string | null; threadId?: string | null } };
  try {
    res = await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: encoded, ...(threadId ? { threadId } : {}) },
    });
  } catch (err) {
    throw new EmailSendError("send", err);
  }

  // Gmail doesn't return the RFC822 Message-Id header on send; fetch it
  // right after so later replies in this thread can set In-Reply-To/References.
  // The message is out: nothing here may throw.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  let messageId: string | null = null;
  try {
    const authReader = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmailReader = google.gmail({ version: "v1", auth: authReader });
    const meta = await gmailReader.users.messages.get({
      userId: "me",
      id: res.data.id ?? "",
      format: "metadata",
      metadataHeaders: ["Message-Id"],
    });
    messageId = meta.data.payload?.headers?.find((h) => h.name?.toLowerCase() === "message-id")?.value ?? null;
  } catch (err) {
    console.error("[outreach/gmail] failed to fetch Message-Id after send:", err);
  }

  return { id: res.data.id ?? null, messageId, threadId: res.data.threadId ?? null };
}

export type SentMessage = {
  id: string;
  threadId: string | null;
  messageId: string | null;
  sentAt: Date | null;
};

function normalizedSubject(subject: string | null | undefined): string {
  return (subject ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Looks in `from`'s Sent folder for the campaign email an unsettled
 * outreach_emails row stands for (sendReconcile.ts). A message carrying
 * SEND_ID_HEADER matches by that id alone; one without it (sent before the
 * header existed) matches by recipient, subject and time. Throws when Gmail
 * cannot be asked; null means it was asked and the message is not there.
 */
export async function findSentMessage(
  from: string,
  search: { to: string; subject: string | null; sendId: string; after: Date },
): Promise<SentMessage | null> {
  const auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = google.gmail({ version: "v1", auth });
  // Two minutes of slack for clock skew between this server and Gmail.
  const earliest = search.after.getTime() - 2 * 60 * 1000;
  const list = await gmail.users.messages.list({
    userId: "me",
    q: `in:sent to:"${search.to.replace(/"/g, "")}" after:${Math.floor(earliest / 1000)}`,
    maxResults: 20,
  });
  const wanted = normalizedSubject(search.subject);
  for (const { id } of list.data.messages ?? []) {
    if (!id) continue;
    const meta = await gmail.users.messages.get({
      userId: "me",
      id,
      format: "metadata",
      metadataHeaders: ["Subject", "Message-Id", SEND_ID_HEADER],
    });
    const headers = meta.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    const sentAt = meta.data.internalDate ? new Date(Number(meta.data.internalDate)) : null;
    const sendId = header(SEND_ID_HEADER);
    const matches = sendId
      ? sendId === search.sendId
      : Boolean(wanted) && normalizedSubject(header("Subject")) === wanted && sentAt !== null && sentAt.getTime() >= earliest;
    if (matches) {
      return { id, threadId: meta.data.threadId ?? null, messageId: header("Message-Id"), sentAt };
    }
  }
  return null;
}

export type WatchResult = { ok: true; expiration: string | null; historyId: string | null } | { ok: false; error: string };

/**
 * Registers (or renews) Gmail Pub/Sub push notifications for this mailbox.
 * Expires after ~7 days per Gmail's own limit — call again periodically
 * (see /api/outreach/mailboxes/watch) to keep it alive.
 */
export async function registerWatch(emailAddress: string, topicName: string): Promise<WatchResult> {
  try {
    const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmail = google.gmail({ version: "v1", auth });
    const res = await gmail.users.watch({
      userId: "me",
      requestBody: { topicName, labelIds: ["INBOX"] },
    });
    return { ok: true, expiration: res.data.expiration ?? null, historyId: res.data.historyId ?? null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export type InboundMessage = {
  gmailMessageId: string;
  threadId: string | null;
  fromEmail: string | null;
  fromName: string | null;
  /** First To address; kept for rows and readers that predate `to`. */
  toEmail: string | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  replyTo: EmailAddress[];
  /** Cc addresses as plain strings; kept for compatibility with `cc`. */
  ccEmails: string[];
  subject: string | null;
  bodyText: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  internalDate: Date | null;
};

/**
 * Best-effort body from a Gmail message payload: the first text/plain part
 * with any text in it, else the first text/html part (replyBridge turns HTML
 * into text). A blank text/plain part does not count: Outlook auto-replies
 * carry an empty one ("\r\n") beside the HTML that holds the message.
 */
export function extractBodyText(payload: import("googleapis").gmail_v1.Schema$MessagePart | undefined): string | null {
  return findPart(payload, "text/plain") ?? findPart(payload, "text/html");
}

function findPart(payload: import("googleapis").gmail_v1.Schema$MessagePart | undefined, mimeType: string): string | null {
  if (!payload) return null;
  if (payload.mimeType === mimeType && payload.body?.data) {
    const text = Buffer.from(payload.body.data, "base64").toString("utf-8");
    if (text.trim()) return text;
  }
  for (const part of payload.parts ?? []) {
    const found = findPart(part, mimeType);
    if (found) return found;
  }
  return null;
}

/** True if a Gmail API error is a 404 from an expired/invalid history cursor (retention window passed, or the id predates the mailbox's history). */
export function isStaleHistoryCursorError(err: unknown): boolean {
  const code = (err as { code?: number | string } | null)?.code;
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return code === 404 || code === "404" || status === 404;
}

/**
 * Fetches messages new since `startHistoryId` (Gmail History API, incremental
 * sync). Returns only messages added to INBOX (i.e. inbound mail, not our
 * own sends) along with the new history cursor to store for next time.
 * Throws on a stale cursor (see isStaleHistoryCursorError) — callers should
 * catch that and re-bootstrap from the current profile historyId.
 */
export async function fetchNewInboundMessages(
  emailAddress: string,
  startHistoryId: string,
): Promise<{ messages: InboundMessage[]; newHistoryId: string | null }> {
  const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = google.gmail({ version: "v1", auth });

  const messageIds = new Set<string>();
  let newHistoryId: string | null = startHistoryId;
  let pageToken: string | undefined;

  do {
    const res = await gmail.users.history.list({
      userId: "me",
      startHistoryId,
      historyTypes: ["messageAdded"],
      labelId: "INBOX",
      pageToken,
    });
    for (const h of res.data.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        if (added.message?.id) messageIds.add(added.message.id);
      }
    }
    if (res.data.historyId) newHistoryId = res.data.historyId;
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  const messages: InboundMessage[] = [];
  for (const id of messageIds) {
    // Fail the whole batch if a message cannot be fetched: returning a newer
    // history cursor with a missing message would make that loss permanent,
    // and throwing keeps the old cursor available for retry. The exception is
    // a message deleted since history listed it (404): there is nothing left
    // to fetch, and letting the 404 escape would read as an expired cursor
    // and skip every other message in the batch.
    let msg;
    try {
      msg = await gmail.users.messages.get({ userId: "me", id, format: "full" });
    } catch (err) {
      if (isStaleHistoryCursorError(err)) {
        console.warn(`[outreach/gmail] message ${id} was deleted before it could be read; skipped`);
        continue;
      }
      throw err;
    }
    const headers = msg.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    const from = parseAddressHeader(header("From"))[0];
    const to = parseAddressHeader(header("To"));
    const cc = parseAddressHeader(header("Cc"));

    messages.push({
      gmailMessageId: id,
      threadId: msg.data.threadId ?? null,
      fromEmail: from?.email ?? null,
      fromName: from?.name ?? null,
      toEmail: to[0]?.email ?? null,
      to,
      cc,
      replyTo: parseAddressHeader(header("Reply-To")),
      ccEmails: cc.map((a) => a.email),
      subject: header("Subject"),
      bodyText: extractBodyText(msg.data.payload ?? undefined),
      messageId: header("Message-Id"),
      inReplyTo: header("In-Reply-To"),
      internalDate: msg.data.internalDate ? new Date(Number(msg.data.internalDate)) : null,
    });
  }

  return { messages, newHistoryId };
}

/**
 * Re-reads one message's To/Cc/Reply-To headers. Used to repair rows stored
 * before inbound parsing kept every recipient (it kept only the first To).
 * Returns null when the message no longer exists in the mailbox.
 */
export async function fetchMessageRecipients(
  emailAddress: string,
  gmailMessageId: string,
): Promise<{ to: EmailAddress[]; cc: EmailAddress[]; replyTo: EmailAddress[] } | null> {
  const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = google.gmail({ version: "v1", auth });
  try {
    const msg = await gmail.users.messages.get({
      userId: "me",
      id: gmailMessageId,
      format: "metadata",
      metadataHeaders: ["To", "Cc", "Reply-To"],
    });
    const headers = msg.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    return {
      to: parseAddressHeader(header("To")),
      cc: parseAddressHeader(header("Cc")),
      replyTo: parseAddressHeader(header("Reply-To")),
    };
  } catch (err) {
    if (isStaleHistoryCursorError(err)) return null; // 404: deleted or purged
    throw err;
  }
}
