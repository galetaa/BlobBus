ALTER TABLE event_contents ADD CHECK(octet_length(payload)<=126972);
GRANT SELECT ON ALL TABLES IN SCHEMA reader TO bb_reader;
GRANT INSERT ON lanes,event_contents,event_signatures,lane_positions,position_candidates,conflict_evidence TO bb_reader;
GRANT UPDATE(disputed) ON lane_positions TO bb_reader;
