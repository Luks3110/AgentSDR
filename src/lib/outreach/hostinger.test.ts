import { expect, test } from "bun:test";
import { parseHostingerInbound } from "./hostinger";
import { buildRawEmailMessage } from "./mailMessage";

test("SMTP keeps reply and unsubscribe headers without exposing Bcc", async () => {
  const raw = await buildRawEmailMessage({
    from: "sender@example.com",
    to: ["lead@example.com"],
    bcc: ["hidden@example.com"],
    subject: "Reply",
    text: "Hello",
    inReplyTo: "<prior@example.com>",
    references: ["<prior@example.com>"],
    sendId: "send-123",
    unsubscribeUrl: "https://example.com/unsubscribe",
  }, { keepBcc: false, messageId: "<send-123@example.com>" });
  expect(raw.toString()).toContain("In-Reply-To: <prior@example.com>");
  expect(raw.toString()).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  expect(raw.toString()).toContain("Message-ID: <send-123@example.com>");
  expect(raw.toString()).toMatch(/^x-agentsdr-send-id: send-123$/im);
  expect(raw.toString()).not.toContain("hidden@example.com");
});

test("Hostinger IMAP messages keep reply headers and a mailbox-scoped delivery identity", async () => {
  const from = [{ name: "Lead", address: "LEAD@example.com" }];
  const to = [{ address: "sender@example.com" }];
  const raw = await buildRawEmailMessage({
    from: "lead@example.com", to: ["sender@example.com"], subject: "Re: Hello", text: "Interested.",
  });
  const message = await parseHostingerInbound({
    seq: 1, uid: 3, source: raw,
    envelope: { from, to, subject: "Re: Hello", inReplyTo: "<prior@example.com>", messageId: "<reply@example.com>" },
  }, "mailbox-a:456");
  expect(message.gmailMessageId).toBe("hostinger:mailbox-a:456:3");
  expect(message.fromEmail).toBe("lead@example.com");
  expect(message.inReplyTo).toBe("<prior@example.com>");
  expect(message.bodyText?.trim()).toBe("Interested.");
});
