-- Compatible with v1 databases which installed the original example.
-- A v1 installation with no example has no rows to transfer.
CREATE TABLE IF NOT EXISTS effect_outbox(
  subscription_id, event_id, command_key, body, state, attempts, receipt_id, sink_origin, sink_deduplicates
);
CREATE TABLE consumer_effect_outbox_v2(
  subscription_id TEXT NOT NULL, event_id BLOB NOT NULL, command_key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','UNKNOWN','CONFIRMED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0), receipt_id TEXT,
  sink_origin TEXT, sink_deduplicates INTEGER CHECK(sink_deduplicates IN (0,1)),
  CHECK((sink_origin IS NULL)=(sink_deduplicates IS NULL)),
  CHECK((state='PENDING')=(sink_origin IS NULL)),
  CHECK((state='CONFIRMED')=(receipt_id IS NOT NULL)),
  PRIMARY KEY(subscription_id,event_id,command_key),
  FOREIGN KEY(subscription_id,event_id) REFERENCES inbox(subscription_id,event_id)
) STRICT;
INSERT INTO consumer_effect_outbox_v2
SELECT subscription_id,event_id,command_key,body,state,attempts,receipt_id,sink_origin,sink_deduplicates FROM effect_outbox;
-- Preserve user triggers on jobs that reference the final table name.
DROP TABLE effect_outbox;
PRAGMA legacy_alter_table=ON;
ALTER TABLE consumer_effect_outbox_v2 RENAME TO effect_outbox;
PRAGMA legacy_alter_table=OFF;
CREATE INDEX effect_pending ON effect_outbox(state,command_key);
