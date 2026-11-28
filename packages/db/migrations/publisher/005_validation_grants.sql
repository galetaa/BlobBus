GRANT SELECT,INSERT ON event_validation TO bb_publisher;
GRANT UPDATE(verification,reason_codes,schema_result,authorization_result,revision,checked_at,manifest_version) ON event_validation TO bb_publisher;
