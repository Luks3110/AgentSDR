import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { getPlatformCredentials, isPlatformConnected, requirePlatformCredentials } from "@/lib/platform/credentials";
import { inOrg } from "@/lib/tenancy/scope";
import * as gmail from "./gmail";
import { verifyHostingerMailbox, sendHostingerEmail, findHostingerSentMessage } from "./hostinger";
import { mailboxes, type MailboxProvider } from "./schema";
import { EmailSendError } from "./sendErrors";

export async function emailProviderForNewMailbox(address: string): Promise<MailboxProvider> {
  const hostinger = await getPlatformCredentials("hostinger");
  return hostinger?.email === address ? "hostinger" : "google";
}

export async function emailProviderForMailbox(address: string): Promise<MailboxProvider> {
  const [row] = await db.select({ provider: mailboxes.provider }).from(mailboxes)
    .where(and(inOrg(mailboxes), eq(mailboxes.emailAddress, address))).limit(1);
  return row?.provider ?? "google";
}

export async function hostingerCredentials(address: string) {
  const credentials = await requirePlatformCredentials("hostinger");
  if (credentials.email !== address) {
    throw new Error("The Hostinger connection is for a different mailbox");
  }
  return credentials;
}

export async function isMailboxProviderConnected(provider: MailboxProvider, address: string) {
  if (provider === "google") return isPlatformConnected("google");
  const credentials = await getPlatformCredentials("hostinger");
  return credentials?.email === address;
}

export async function testMailboxConnection(address: string, provider: MailboxProvider): Promise<gmail.MailboxConnectionTest> {
  if (provider === "google") return gmail.testMailboxConnection(address);
  try {
    const historyId = await verifyHostingerMailbox(await hostingerCredentials(address));
    return { ok: true, profileEmail: address, historyId };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Hostinger mailbox test failed" };
  }
}

export async function sendEmail(input: gmail.SendEmailParams, provider?: MailboxProvider): Promise<gmail.SendEmailResult> {
  const resolved = provider ?? await emailProviderForMailbox(input.from);
  if (resolved === "google") return gmail.sendEmail(input);
  const credentials = await hostingerCredentials(input.from).catch(() => {
    throw new EmailSendError("auth", Object.assign(new Error("Hostinger mailbox is disconnected"), { status: 401 }));
  });
  return sendHostingerEmail(credentials, input);
}

export async function findSentMessage(
  from: string,
  search: Parameters<typeof gmail.findSentMessage>[1],
  provider: MailboxProvider = "google",
) {
  if (provider === "google") return gmail.findSentMessage(from, search);
  return findHostingerSentMessage(await hostingerCredentials(from), search.sendId);
}
