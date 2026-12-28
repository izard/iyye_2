-- Copyright 2026 Alexander Komarov
-- SPDX-License-Identifier: Apache-2.0
--
-- An address can pass from one person to another and back: the history keeps each time someone held it, from
-- when to when, so `/forget` redacts only that person's mail. `held_from` NULL: not known (before this).

CREATE TABLE contact_email_history_new (
	contact_id TEXT NOT NULL REFERENCES contacts (id),
	address TEXT NOT NULL,
	held_from TEXT,
	replaced_at TEXT NOT NULL
);
INSERT INTO contact_email_history_new (contact_id, address, held_from, replaced_at)
	SELECT contact_id, address, NULL, replaced_at FROM contact_email_history;
DROP TABLE contact_email_history;
ALTER TABLE contact_email_history_new RENAME TO contact_email_history;
CREATE INDEX contact_email_history_address ON contact_email_history (address);

-- What 053 left of mail an earlier `/forget` redacted: the Message-ID in the event's key (kept only as a hash,
-- as `hashedMailKey` writes it), and the sender's address in the owner's "was not verified" notice.
UPDATE OR IGNORE events SET dedup_key = 'email:sha256:' || iyye_sha256(dedup_key)
WHERE dedup_key NOT LIKE 'email:sha256:%'
  AND id IN (SELECT event_id FROM email_inbox m WHERE m.from_address = '[forgotten]' AND m.event_id IS NOT NULL
	AND events.dedup_key <> 'email:' || m.uidvalidity || ':' || m.uid);
UPDATE web_feed SET text = '[forgotten]' WHERE action_id IN (
	SELECT a.id FROM actions a JOIN email_inbox m ON a.idempotency_key = 'notice:email-unverified:' || m.id
	WHERE m.from_address = '[forgotten]');
UPDATE actions SET content = '[forgotten]' WHERE content IS NOT NULL AND idempotency_key IN (
	SELECT 'notice:email-unverified:' || id FROM email_inbox WHERE from_address = '[forgotten]');
