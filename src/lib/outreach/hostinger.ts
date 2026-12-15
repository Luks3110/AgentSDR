import "server-only";

import { randomUUID } from "node:crypto";
import { ImapFlow, type FetchMessageObject } from "imapflow";
import nodemailer from "nodemailer";
import PostalMime from "postal-mime";
import type { PlatformCredentials } from "@/lib/platform/catalog";
import type { EmailAddress } from "@/lib/email/recipients";
import { buildRawEmailMessage, SEND_ID_HEADER, type SendEmailParams, type SendEmailResult } from "./mailMessage";
import type { InboundMessage, SentMessage } from "./gmail";
import { EmailSendError } from "./sendErrors";

type Credentials = PlatformCredentials["hostinger"];
const MAX_BATCH = 30;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

function smtp(credentials: Credentials) {
  return nodemailer.createTransport({
    host: "smtp.hostinger.com", port: 465, secure: true,
    auth: { user: credentials.email, pass: credentials.password },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
}

async function withImap<T>(credentials: Credentials, run: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: "imap.hostinger.com", port: 993, secure: true,
    auth: { user: credentials.email, pass: credentials.password },
    logger: false, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
  client.on("error", () => { /* In-flight IMAP commands reject on connection errors. */ });
  try {
    await client.connect();
    return await run(client);
  } finally {
    client.close();
  }
}

async function sentFolder(client: ImapFlow) {
  const folders = await client.list();
  const sent = folders.find((folder) => folder.specialUse === "\\Sent")
    ?? folders.find((folder) => folder.path.toLowerCase() === "sent");
  if (!sent) throw new Error("Hostinger Mail has no Sent folder");
  return sent.path;
}

function inboxCursor(client: ImapFlow) {
  const mailbox = client.mailbox;
  if (!mailbox || !mailbox.uidNext || !mailbox.uidValidity) throw new Error("Hostinger Mail did not provide an inbox cursor");
  return { validity: String(mailbox.uidValidity), lastUid: mailbox.uidNext - 1 };
}

export async function verifyHostingerMailbox(credentials: Credentials) {
  const transport = smtp(credentials);
  try {
    await transport.verify();
  } catch {
    throw new Error("Hostinger SMTP connection failed. Check the mailbox address and password.");
  } finally {
    transport.close();
  }
  try {
    return await withImap(credentials, async (client) => {
      await sentFolder(client);
      await client.mailboxOpen("INBOX", { readOnly: true });
      const { validity, lastUid } = inboxCursor(client);
      return `${validity}:${lastUid}`;
    });
  } catch {
    throw new Error("Hostinger IMAP connection failed. Check that the mailbox and its Sent folder are accessible.");
  }
}

export async function sendHostingerEmail(credentials: Credentials, params: SendEmailParams): Promise<SendEmailResult> {
  const messageId = `<${params.sendId ?? randomUUID()}@${credentials.email.split("@")[1]}>`;
  let raw: Buffer;
  try {
    raw = await buildRawEmailMessage(params, { keepBcc: false, messageId });
  } catch (err) {
    throw new EmailSendError("prepare", err);
  }
  const transport = smtp(credentials);
  try {
    const result = await transport.sendMail({
      envelope: { from: credentials.email, to: [...params.to, ...(params.cc ?? []), ...(params.bcc ?? [])] },
      raw,
    });
    if (!result.accepted.length) throw new Error("Hostinger accepted no recipients");
  } catch (err) {
    if ((err as { code?: string }).code === "EAUTH") {
      throw new EmailSendError("auth", Object.assign(new Error("Hostinger rejected mailbox credentials"), { status: 401 }));
    }
    // A network interruption after DATA may already have delivered the message.
    throw new EmailSendError("send", new Error("Hostinger SMTP did not confirm delivery"));
  } finally {
    transport.close();
  }

  // SMTP has accepted the message. A failure storing the copy must never cause
  // a retry of the SMTP operation.
  try {
    await withImap(credentials, async (client) => client.append(await sentFolder(client), raw, ["\\Seen"]));
  } catch {
    console.warn("[outreach/hostinger] delivered email could not be copied to Sent");
  }
  return { id: messageId, messageId, threadId: null };
}

export async function findHostingerSentMessage(credentials: Credentials, sendId: string): Promise<SentMessage> {
  return withImap(credentials, async (client) => {
    await client.mailboxOpen(await sentFolder(client), { readOnly: true });
    const uids = await client.search({ header: { [SEND_ID_HEADER]: sendId } }, { uid: true });
    if (uids && uids.length) {
      const match = await client.fetchOne(uids[0], { headers: [SEND_ID_HEADER], envelope: true, internalDate: true }, { uid: true });
      const messageId = match && match.envelope?.messageId;
      if (match && messageId && match.headers?.toString().split(/\r?\n/).some((line) =>
        line.toLowerCase() === `${SEND_ID_HEADER.toLowerCase()}: ${sendId.toLowerCase()}`)) {
        return { id: messageId, messageId, threadId: null, sentAt: match.internalDate ? new Date(match.internalDate) : null };
      }
    }
    // SMTP may have delivered before the Sent copy was written. The existing
    // reconciler must treat absence as uncertain, never as permission to retry.
    throw new Error("Hostinger Sent does not confirm delivery");
  });
}

function addresses(values: { address?: string; name?: string }[] | undefined): EmailAddress[] {
  return (values ?? []).flatMap(({ address, name }) => address
    ? [{ email: address.toLowerCase(), name: name || null }]
    : []);
}

export async function parseHostingerInbound(message: FetchMessageObject, identity: string): Promise<InboundMessage> {
  const parsed = message.source
    ? await PostalMime.parse(message.source, { maxNestingDepth: 32 })
    : null;
  const envelope = message.envelope;
  const to = addresses(envelope?.to);
  const cc = addresses(envelope?.cc);
  const [from] = addresses(envelope?.from);
  return {
    // Existing email/CRM storage uses this legacy field name for provider IDs.
    gmailMessageId: `hostinger:${identity}:${message.uid}`,
    threadId: null,
    fromEmail: from?.email ?? null,
    fromName: from?.name ?? null,
    toEmail: to[0]?.email ?? null,
    to,
    cc,
    replyTo: addresses(envelope?.replyTo),
    ccEmails: cc.map(({ email }) => email),
    subject: envelope?.subject ?? null,
    bodyText: parsed?.text?.trim() || parsed?.html || null,
    messageId: envelope?.messageId ?? null,
    inReplyTo: envelope?.inReplyTo ?? null,
    internalDate: message.internalDate ? new Date(message.internalDate) : null,
  };
}

export class StaleHostingerCursor extends Error {}

export async function fetchHostingerMessages(credentials: Credentials, mailboxId: string, cursor: string) {
  return withImap(credentials, async (client) => {
    await client.mailboxOpen("INBOX", { readOnly: true });
    const { validity, lastUid } = inboxCursor(client);
    const [previousValidity, previousUid] = cursor.split(":");
    const completed = Number(previousUid);
    if (previousValidity !== validity || !Number.isSafeInteger(completed) || completed < 0 || completed > lastUid) {
      throw new StaleHostingerCursor();
    }
    const next = Math.min(completed + MAX_BATCH, lastUid);
    if (next === completed) return { messages: [], newHistoryId: cursor, pending: false };
    const options = { uid: true } as const;
    const range = `${completed + 1}:${next}`;
    const messages = await client.fetchAll(range, { envelope: true, internalDate: true, size: true }, options);
    const result: InboundMessage[] = [];
    for (const message of messages) {
      if (message.uid <= completed || message.uid > next) continue;
      if (message.size && message.size <= MAX_SOURCE_BYTES) {
        const raw = await client.fetchOne(message.uid, { source: true }, options);
        if (!raw) continue; // removed between the metadata and source fetch
        if (!raw.source) throw new Error("Hostinger did not return the message body");
        message.source = raw.source;
      }
      result.push(await parseHostingerInbound(message, `${mailboxId}:${validity}`));
    }
    return { messages: result, newHistoryId: `${validity}:${next}`, pending: next < lastUid };
  });
}
