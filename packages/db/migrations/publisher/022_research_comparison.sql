-- Private comparison profiles live in the existing fenced decision journal.
-- Production workers must reject an accidentally reused research context without
-- scanning its normal scheduler wait history on every dispatch tick.
CREATE INDEX scheduler_research_profile_binding ON scheduler_waits(context_id,id)
 WHERE decision ? 'researchComparison';
