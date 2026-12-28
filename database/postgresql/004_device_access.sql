BEGIN;
-- Call only after OIDC and device signature verification by the sync service.
CREATE FUNCTION sync.confirm_pairing(pair_id uuid, challenge bytea, expected_epoch integer,
    expected_set bigint, boxes jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE aid uuid := nullif(current_setting('nutri.account_id',true),'')::uuid;
        did uuid := nullif(current_setting('nutri.device_id',true),'')::uuid;
        a sync.account;
        pair sync.pairing;
BEGIN
    SELECT * INTO STRICT a FROM sync.account WHERE account_id=aid FOR UPDATE;
    IF NOT EXISTS(SELECT FROM sync.device WHERE account_id=aid AND device_id=did AND state='trusted')
        THEN RAISE EXCEPTION 'device_forbidden'; END IF;
    SELECT * INTO STRICT pair FROM sync.pairing WHERE account_id=aid AND pairing_id=pair_id FOR UPDATE;
    IF pair.consumed_at IS NOT NULL OR pair.expires_at<=clock_timestamp()
        OR encode(sha256(challenge),'hex') IS DISTINCT FROM pair.challenge_hash::text
        OR NOT EXISTS(SELECT FROM sync.device WHERE account_id=aid AND device_id=pair.recipient AND state='pending')
        THEN RAISE EXCEPTION 'invalid_pairing'; END IF;
    IF (expected_epoch,expected_set) IS DISTINCT FROM (a.current_epoch,a.device_set_version)
        THEN RAISE EXCEPTION 'device_set_changed'; END IF;
    IF jsonb_typeof(boxes) IS DISTINCT FROM 'array' OR
        ARRAY(SELECT epoch FROM sync.epoch WHERE account_id=aid ORDER BY epoch)
        IS DISTINCT FROM ARRAY(SELECT (b->>'epoch')::integer FROM jsonb_array_elements(boxes) b ORDER BY 1)
        THEN RAISE EXCEPTION 'epoch_set_mismatch'; END IF;
    INSERT INTO sync.envelope(account_id,epoch,recipient,issuer_device,pairing_id,wrapped_key,signature)
        SELECT aid,(b->>'epoch')::integer,pair.recipient,did,pair_id,decode(b->>'wrapped_key','base64'),
            decode(b->>'signature','base64') FROM jsonb_array_elements(boxes) b;
    UPDATE sync.pairing SET consumed_at=clock_timestamp(),issuer_device=did WHERE account_id=aid AND pairing_id=pair_id;
    UPDATE sync.device SET state='trusted' WHERE account_id=aid AND device_id=pair.recipient;
    UPDATE sync.account SET device_set_version=device_set_version+1 WHERE account_id=aid;
END $$;

CREATE FUNCTION sync.pull(after_cursor bigint, page_size integer)
RETURNS TABLE(event sync.change, resolved_ops uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE aid uuid := nullif(current_setting('nutri.account_id',true),'')::uuid;
        did uuid := nullif(current_setting('nutri.device_id',true),'')::uuid;
BEGIN
    IF after_cursor IS NULL OR after_cursor<0 OR page_size IS NULL OR page_size NOT BETWEEN 1 AND 250
        THEN RAISE EXCEPTION 'invalid_page'; END IF;
    PERFORM FROM sync.account WHERE account_id=aid FOR SHARE;
    IF NOT EXISTS(SELECT FROM sync.device WHERE account_id=aid AND device_id=did AND state='trusted')
        THEN RAISE EXCEPTION 'device_forbidden'; END IF;
    RETURN QUERY SELECT c, ARRAY(SELECT r.conflict_op FROM sync.resolution r
        WHERE r.account_id=aid AND r.resolved_by=c.op_id ORDER BY r.conflict_op)
        FROM sync.change c WHERE c.account_id=aid AND c.cursor_no>after_cursor
        ORDER BY c.cursor_no LIMIT page_size;
END $$;

-- boxes is an array of {recipient:uuid, wrapped_key:base64, signature:base64}.
-- Verify signatures and the expected recipient key fingerprints before calling.
CREATE FUNCTION sync.revoke_and_rotate(target uuid, expected_epoch integer, expected_set bigint, boxes jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE aid uuid := nullif(current_setting('nutri.account_id',true),'')::uuid;
        did uuid := nullif(current_setting('nutri.device_id',true),'')::uuid;
        a sync.account;
        next_epoch integer;
BEGIN
    SELECT * INTO STRICT a FROM sync.account WHERE account_id=aid FOR UPDATE;
    IF NOT EXISTS(SELECT FROM sync.device WHERE account_id=aid AND device_id=did AND state='trusted')
        OR target=did THEN RAISE EXCEPTION 'device_forbidden'; END IF;
    IF (expected_epoch,expected_set) IS DISTINCT FROM (a.current_epoch,a.device_set_version)
        THEN RAISE EXCEPTION 'device_set_changed'; END IF;
    UPDATE sync.device SET state='revoked',revoked_at=clock_timestamp()
        WHERE account_id=aid AND device_id=target AND state='trusted';
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_target'; END IF;
    IF jsonb_typeof(boxes) IS DISTINCT FROM 'array' OR
        ARRAY(SELECT device_id FROM sync.device WHERE account_id=aid AND state='trusted' ORDER BY device_id)
        IS DISTINCT FROM ARRAY(SELECT (b->>'recipient')::uuid FROM jsonb_array_elements(boxes) b ORDER BY 1)
        THEN RAISE EXCEPTION 'recipient_set_mismatch'; END IF;
    next_epoch:=a.current_epoch+1;
    INSERT INTO sync.epoch(account_id,epoch) VALUES(aid,next_epoch);
    INSERT INTO sync.envelope(account_id,epoch,recipient,issuer_device,wrapped_key,signature)
        SELECT aid,next_epoch,(b->>'recipient')::uuid,did,decode(b->>'wrapped_key','base64'),
            decode(b->>'signature','base64') FROM jsonb_array_elements(boxes) b;
    UPDATE sync.account SET current_epoch=next_epoch,device_set_version=device_set_version+1 WHERE account_id=aid;
    RETURN next_epoch;
END $$;
REVOKE ALL ON FUNCTION sync.confirm_pairing(uuid,bytea,integer,bigint,jsonb),
    sync.pull(bigint,integer), sync.revoke_and_rotate(uuid,integer,bigint,jsonb) FROM PUBLIC;
INSERT INTO meta.migration(version) VALUES (4);
COMMIT;
