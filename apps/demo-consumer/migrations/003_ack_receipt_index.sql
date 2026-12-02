CREATE INDEX acknowledged_local_commit ON ack_outbox(local_commit_id)
WHERE state='ACKNOWLEDGED';
