-- Only provisioning identifies the primary payment account for this application.
-- Other payer accounts (including fallback) retain their independent ledgers.
CREATE TABLE sender_policy_bindings (
  context_id uuid PRIMARY KEY, account_id uuid NOT NULL,
  deployment_budget bb_uint256 NOT NULL, max_fee bb_uint256 NOT NULL,
  priority_fee bb_uint256 NOT NULL CHECK(priority_fee<=max_fee),
  blob_fee bb_uint256 NOT NULL, gas_cap bb_uint256 NOT NULL,
  FOREIGN KEY(context_id,account_id) REFERENCES sender_budgets
);
GRANT SELECT ON sender_policy_bindings TO bb_publisher;

CREATE VIEW active_sender_limits WITH (security_invoker=true) AS
  SELECT p.*,a.policy_version,b.total_wei,b.reserved_wei,b.finalized_wei,b.revision,s.address,
    coalesce((v.document->'money'->>'maxFeePerGas')::bb_uint256,p.max_fee) AS active_fee,
    coalesce((v.document->'money'->>'maxPriorityFeePerGas')::bb_uint256,p.priority_fee) AS active_tip,
    coalesce((v.document->'money'->>'maxFeePerBlobGas')::bb_uint256,p.blob_fee) AS active_blob_fee,
    coalesce((v.document->'money'->>'maxGasLimit')::bb_uint256,p.gas_cap) AS active_gas_cap
  FROM sender_policy_bindings p JOIN sender_budgets b USING(context_id,account_id)
  JOIN signer_accounts s ON s.id=p.account_id JOIN admission_counters a USING(context_id)
  LEFT JOIN policy_versions v ON v.context_id=p.context_id AND v.version=a.policy_version;
GRANT SELECT ON active_sender_limits TO bb_publisher;

-- Activation and a new reservation both serialize on admission_counters. The
-- new ceiling may be below prior obligations. Those obligations remain payable.
CREATE FUNCTION activate_sender_budget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,publisher,pg_temp AS $$
DECLARE limits json;
BEGIN
  SELECT document->'money' INTO STRICT limits FROM policy_versions WHERE context_id=NEW.context_id AND version=NEW.version;
  UPDATE sender_budgets b SET total_wei=coalesce((limits->>'totalBudgetWei')::bb_uint256,p.deployment_budget),revision=b.revision+1
  FROM sender_policy_bindings p WHERE p.context_id=NEW.context_id AND b.context_id=p.context_id AND b.account_id=p.account_id
  AND b.total_wei IS DISTINCT FROM coalesce((limits->>'totalBudgetWei')::bb_uint256,p.deployment_budget);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION activate_sender_budget() FROM PUBLIC;
CREATE TRIGGER apply_sender_budget AFTER INSERT ON policy_activations FOR EACH ROW EXECUTE FUNCTION activate_sender_budget();

CREATE FUNCTION check_attempt_limits() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,publisher,pg_temp AS $$
DECLARE caps record;
BEGIN
  SELECT a.active_fee,a.active_tip,a.active_blob_fee,a.active_gas_cap,f.gas_limit INTO caps
    FROM nonce_families f JOIN active_sender_limits a ON f.context_id=a.context_id AND f.signer_account_id=a.account_id
    WHERE f.id=NEW.family_id;
  IF FOUND THEN
    IF NEW.max_fee>caps.active_fee OR NEW.tip>caps.active_tip OR NEW.blob_fee>caps.active_blob_fee THEN RAISE EXCEPTION 'FEE_CAP'; END IF;
    -- Fee replacement keeps the gas limit of the previously prepared family.
    IF NEW.generation=0 AND caps.gas_limit>caps.active_gas_cap THEN RAISE EXCEPTION 'GAS_CAP'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_versioned_attempt_fees BEFORE INSERT ON tx_attempts FOR EACH ROW EXECUTE FUNCTION check_attempt_limits();
