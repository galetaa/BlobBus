CREATE TABLE producer_checkpoints (
  command_key TEXT PRIMARY KEY, request_identity TEXT NOT NULL,
  checkpoint_id BLOB NOT NULL CHECK(length(checkpoint_id)=32), statement TEXT NOT NULL,
  signature BLOB CHECK(length(signature)=65), relay_operation_id TEXT,
  CHECK(relay_operation_id IS NULL OR signature IS NOT NULL)
) STRICT;
CREATE TRIGGER checkpoint_statement_immutable BEFORE UPDATE OF command_key,request_identity,checkpoint_id,statement ON producer_checkpoints
BEGIN SELECT RAISE(ABORT,'immutable checkpoint'); END;
CREATE TRIGGER checkpoint_signature_immutable BEFORE UPDATE OF signature ON producer_checkpoints WHEN OLD.signature IS NOT NULL
BEGIN SELECT RAISE(ABORT,'immutable checkpoint signature'); END;
CREATE TRIGGER checkpoint_receipt_immutable BEFORE UPDATE OF relay_operation_id ON producer_checkpoints WHEN OLD.relay_operation_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'immutable checkpoint receipt'); END;
CREATE TRIGGER retain_producer_checkpoint BEFORE DELETE ON producer_checkpoints
BEGIN SELECT RAISE(ABORT,'immutable checkpoint'); END;
