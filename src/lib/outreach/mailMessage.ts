import MailComposer from "nodemailer/lib/mail-composer";

/** Our own header on every campaign send: the outreach_emails row id, so the reconciler can find exactly that message in Sent. */
export const SEND_ID_HEADER = "X-AgentSDR-Send-Id";

export type SendEmailResult = {
  id: string | null;
  messageId: string | null;
  threadId: string | null;
};

export type SendEmailParams = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  cc?: string[];
  bcc?: string[];
  /** Sender display name. Without it Gmail shows the address's local part —
   *  "pgarg" rather than "Pulkit Garg". */
  fromName?: string | null;
  /** Opt-out URL. Adds List-Unsubscribe headers — the signal Gmail and Outlook
   *  weight when scoring spam, and what renders their native "Unsubscribe"
   *  button next to the sender name. */
  unsubscribeUrl?: string;
  /** The outreach_emails row this send settles; written as SEND_ID_HEADER. */
  sendId?: string;
};

/**
 * Builds the RFC 2822 message submitted to Gmail's `raw` field.
 *
 * Gmail derives every recipient from the To, Cc, and Bcc MIME headers. Mail
 * Composer normally removes Bcc before serializing for SMTP transports (where
 * Bcc recipients live in the separate envelope), so retain it here: the Gmail
 * API has no separate envelope field. Gmail handles hiding Bcc recipients from
 * the delivered copies.
 */
export async function buildRawEmailMessage(
  params: SendEmailParams,
  options: { keepBcc?: boolean; messageId?: string } = {},
): Promise<Buffer> {
  const { from, to, subject, text, html, inReplyTo, references, cc, bcc, unsubscribeUrl, fromName, sendId } = params;

  const mail = new MailComposer({
    // RFC 5322 display name. Quoted and with embedded quotes/backslashes
    // escaped, so a name containing a comma or quote can't break the header.
    from: fromName ? `"${fromName.replace(/["\\]/g, "\\$&")}" <${from}>` : from,
    to,
    cc,
    bcc,
    subject,
    messageId: options.messageId,
    text,
    html: html ?? text,
    headers: {
      ...(sendId ? { [SEND_ID_HEADER]: sendId } : {}),
      ...(inReplyTo ? { "In-Reply-To": inReplyTo } : {}),
      ...(references && references.length ? { References: references.join(" ") } : {}),
      ...(unsubscribeUrl
        ? {
            "List-Unsubscribe": `<${unsubscribeUrl}>`,
            // RFC 8058 one-click. Requires the endpoint to accept POST.
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : {}),
    },
  });

  const message = mail.compile();
  // MailComposer defaults to SMTP's behaviour of stripping Bcc from the
  // serialized message. Gmail's raw-message API instead uses that header to
  // identify Bcc recipients, so it must be retained until Gmail accepts it.
  message.keepBcc = options.keepBcc ?? true;

  return new Promise<Buffer>((resolve, reject) =>
    message.build((err, raw) => (err ? reject(err) : resolve(raw))),
  );
}

