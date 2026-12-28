BEGIN;
CREATE SCHEMA sync;
CREATE TABLE sync.account (
    account_id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL,
    current_epoch integer NOT NULL CHECK(current_epoch>0),
    device_set_version bigint NOT NULL DEFAULT 1 CHECK(device_set_version>0),
    last_cursor bigint NOT NULL DEFAULT 0 CHECK(last_cursor>=0), UNIQUE(issuer,subject)
);
CREATE TABLE sync.epoch (
    account_id uuid NOT NULL REFERENCES sync.account, epoch integer NOT NULL CHECK(epoch>0),
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(account_id,epoch)
);
ALTER TABLE sync.account ADD FOREIGN KEY(account_id,current_epoch)
    REFERENCES sync.epoch DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE sync.device (
    account_id uuid NOT NULL REFERENCES sync.account, device_id uuid NOT NULL,
    nonce_prefix integer GENERATED ALWAYS AS IDENTITY UNIQUE,
    box_public bytea NOT NULL CHECK(octet_length(box_public)=32),
    sign_public bytea NOT NULL CHECK(octet_length(sign_public)=32),
    state text NOT NULL CHECK(state IN ('pending','trusted','revoked')),
    added_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
    PRIMARY KEY(account_id,device_id), UNIQUE(sign_public), UNIQUE(box_public),
    CHECK((state='revoked')=(revoked_at IS NOT NULL))
);
CREATE TABLE sync.pairing (
    account_id uuid NOT NULL, pairing_id uuid NOT NULL, recipient uuid NOT NULL,
    challenge_hash meta.digest256 NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
    issuer_device uuid, consumed_at timestamptz,
    PRIMARY KEY(account_id,pairing_id),
    FOREIGN KEY(account_id,recipient) REFERENCES sync.device,
    FOREIGN KEY(account_id,issuer_device) REFERENCES sync.device,
    CHECK((consumed_at IS NULL)=(issuer_device IS NULL)),
    CHECK(consumed_at IS NULL OR (consumed_at<expires_at AND recipient<>issuer_device))
);
CREATE TABLE sync.envelope (
    account_id uuid NOT NULL, epoch integer NOT NULL, recipient uuid NOT NULL,
    issuer_device uuid NOT NULL, pairing_id uuid, wrapped_key bytea NOT NULL CHECK(octet_length(wrapped_key)>0),
    signature bytea NOT NULL CHECK(octet_length(signature)=64), PRIMARY KEY(account_id,epoch,recipient),
    FOREIGN KEY(account_id,epoch) REFERENCES sync.epoch,
    FOREIGN KEY(account_id,recipient) REFERENCES sync.device,
    FOREIGN KEY(account_id,issuer_device) REFERENCES sync.device,
    FOREIGN KEY(account_id,pairing_id) REFERENCES sync.pairing
);
-- Revisions, conflict branches, tombstones and change feed share one immutable log.
CREATE TABLE sync.change (
    account_id uuid NOT NULL, cursor_no bigint NOT NULL CHECK(cursor_no>0),
    op_id uuid NOT NULL, profile_id uuid NOT NULL, device_id uuid NOT NULL,
    base_rev bigint NOT NULL CHECK(base_rev>=0), head_rev bigint NOT NULL CHECK(head_rev>0),
    outcome text NOT NULL CHECK(outcome IN ('applied','conflict')),
    kind text NOT NULL CHECK(kind IN ('put','delete')), epoch integer NOT NULL,
    wire_version integer NOT NULL CHECK(wire_version=1),
    nonce bytea NOT NULL CHECK(octet_length(nonce)=12),
    ciphertext bytea NOT NULL CHECK(octet_length(ciphertext)>=16),
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(account_id,cursor_no), UNIQUE(account_id,op_id), UNIQUE(account_id,epoch,nonce),
    UNIQUE(account_id,profile_id,op_id),
    FOREIGN KEY(account_id,epoch,device_id) REFERENCES sync.envelope(account_id,epoch,recipient),
    CHECK((outcome='applied' AND head_rev=base_rev+1) OR (outcome='conflict' AND base_rev<head_rev))
);
CREATE UNIQUE INDEX accepted_revision ON sync.change(account_id,profile_id,head_rev DESC) WHERE outcome='applied';
CREATE TABLE sync.resolution (
    account_id uuid NOT NULL, profile_id uuid NOT NULL, conflict_op uuid NOT NULL, resolved_by uuid NOT NULL,
    PRIMARY KEY(account_id,conflict_op),
    FOREIGN KEY(account_id,profile_id,conflict_op) REFERENCES sync.change(account_id,profile_id,op_id),
    FOREIGN KEY(account_id,profile_id,resolved_by) REFERENCES sync.change(account_id,profile_id,op_id),
    CHECK(conflict_op<>resolved_by)
);
-- Authentication supplies these transaction-local settings after OIDC + device proof.
-- Use a non-owner NOSUPERUSER NOBYPASSRLS runtime role. Bootstrap/pairing has a
-- separate trusted service path. No runtime role receives direct log writes.
DO $ddl$
DECLARE name text;
BEGIN
    FOREACH name IN ARRAY ARRAY['account','epoch','device','pairing','envelope','change','resolution'] LOOP
        EXECUTE format('ALTER TABLE sync.%I ENABLE ROW LEVEL SECURITY',name);
        EXECUTE format('CREATE POLICY tenant_scope ON sync.%I USING
            (account_id=nullif(current_setting(''nutri.account_id'',true),'''')::uuid)',name);
    END LOOP;
END $ddl$;
-- SECURITY DEFINER has access to tables; account and device are derived only from
-- trusted backend session settings. The function is never exposed to end-user SQL.
CREATE FUNCTION sync.submit(op uuid, profile uuid, base bigint, op_kind text,
    key_epoch integer, ver integer, iv bytea, body bytea, resolve_ops uuid[] DEFAULT '{}')
RETURNS sync.change LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
    aid uuid := nullif(current_setting('nutri.account_id',true),'')::uuid;
    did uuid := nullif(current_setting('nutri.device_id',true),'')::uuid;
    acct sync.account;
    existing sync.change;
    current_head sync.change;
    rec sync.change;
    prev bigint;
    device_prefix integer;
    fixed uuid;
    status text;
BEGIN
    SELECT * INTO STRICT acct FROM sync.account WHERE account_id=aid FOR UPDATE;
    SELECT nonce_prefix INTO device_prefix FROM sync.device
        WHERE account_id=aid AND device_id=did AND state='trusted';
    IF NOT FOUND THEN RAISE EXCEPTION 'device_forbidden'; END IF;
    IF resolve_ops IS NULL OR array_position(resolve_ops,NULL::uuid) IS NOT NULL
        OR cardinality(resolve_ops)<>(SELECT count(DISTINCT x) FROM unnest(resolve_ops) x)
        THEN RAISE EXCEPTION 'invalid_resolution_set'; END IF;
    SELECT * INTO existing FROM sync.change WHERE account_id=aid AND op_id=op;
    IF FOUND THEN
        IF ROW(existing.profile_id,existing.device_id,existing.base_rev,existing.kind,existing.epoch,
               existing.wire_version,existing.nonce,existing.ciphertext) IS DISTINCT FROM
           ROW(profile,did,base,op_kind,key_epoch,ver,iv,body)
            OR ARRAY(SELECT conflict_op FROM sync.resolution WHERE account_id=aid AND resolved_by=op ORDER BY 1)
               <> ARRAY(SELECT x FROM unnest(resolve_ops) x ORDER BY x)
            THEN RAISE EXCEPTION 'operation_id_reused'; END IF;
        RETURN existing;
    END IF;
    IF ver IS DISTINCT FROM 1 OR key_epoch IS DISTINCT FROM acct.current_epoch THEN RAISE EXCEPTION 'version_mismatch'; END IF;
    IF substring(iv FROM 1 FOR 4) IS DISTINCT FROM int4send(device_prefix) THEN RAISE EXCEPTION 'invalid_nonce_prefix'; END IF;
    SELECT * INTO current_head FROM sync.change
        WHERE account_id=aid AND profile_id=profile AND outcome='applied' ORDER BY head_rev DESC LIMIT 1;
    prev := coalesce(current_head.head_rev,0);
    IF current_head.kind='delete' THEN RAISE EXCEPTION 'profile_deleted'; END IF;
    IF base IS NULL OR base<0 OR base>prev OR (op_kind='delete' AND prev=0) THEN RAISE EXCEPTION 'invalid_base'; END IF;
    status := CASE WHEN base=prev THEN 'applied' ELSE 'conflict' END;
    IF cardinality(resolve_ops)>0 AND status='conflict' THEN RAISE EXCEPTION 'resolution_stale'; END IF;
    UPDATE sync.account SET last_cursor=last_cursor+1 WHERE account_id=aid RETURNING last_cursor INTO acct.last_cursor;
    INSERT INTO sync.change(account_id,cursor_no,op_id,profile_id,device_id,base_rev,head_rev,outcome,
        kind,epoch,wire_version,nonce,ciphertext)
    VALUES(aid,acct.last_cursor,op,profile,did,base,CASE WHEN status='applied' THEN prev+1 ELSE prev END,
        status,op_kind,key_epoch,ver,iv,body) RETURNING * INTO rec;
    FOREACH fixed IN ARRAY resolve_ops LOOP
        IF NOT EXISTS(SELECT FROM sync.change WHERE account_id=aid AND profile_id=profile
            AND op_id=fixed AND outcome='conflict') THEN RAISE EXCEPTION 'invalid_conflict'; END IF;
        INSERT INTO sync.resolution VALUES(aid,profile,fixed,op);
    END LOOP;
    RETURN rec;
END $fn$;
REVOKE ALL ON FUNCTION sync.submit(uuid,uuid,bigint,text,integer,integer,bytea,bytea,uuid[]) FROM PUBLIC;

INSERT INTO meta.migration(version) VALUES (2);
COMMIT;
