-- Copyright 2026 Alexander Komarov
-- SPDX-License-Identifier: Apache-2.0
--
-- Addresses the owner stored for someone and later changed or removed, in
-- lower case: only `/forget` reads them, to find that person's old mail (a mail
-- dropped before admission names nobody but its address). Deleted by `/forget`.

CREATE TABLE contact_email_history (
	contact_id TEXT NOT NULL REFERENCES contacts (id),
	address TEXT NOT NULL,
	replaced_at TEXT NOT NULL,
	PRIMARY KEY (contact_id, address)
);

-- Mail dropped before admission whose inbox record an earlier `/forget` redacted, while its event kept the
-- sender and the subject (fixed 2026-12-28).
UPDATE events SET payload_json = json_set(payload_json, '$.subject', '[forgotten]', '$.from', json('null'))
WHERE status = 'dropped' AND channel = 'email'
  AND id IN (SELECT event_id FROM email_inbox WHERE from_address = '[forgotten]' AND event_id IS NOT NULL);
