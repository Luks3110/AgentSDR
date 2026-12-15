ALTER TABLE public.outreach_mailboxes
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'google';
