"""Exercise the v1 schema on a disposable, migrated database (psycopg 3)."""

import argparse
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import sqlite3
import uuid

ROOT = Path(__file__).resolve().parents[1]


def check_device():
    db = sqlite3.connect(":memory:")
    db.executescript((ROOT / "database/sqlite/001_device.sql").read_text("utf-8"))
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
    digest = "a" * 64
    db.execute(
        "INSERT INTO knowledge_package VALUES(1,1,?,x'01',zeroblob(64),'key',x'02',0,0,0)",
        (digest,),
    )
    db.execute("INSERT INTO active_package VALUES(1,1)")
    db.execute("UPDATE knowledge_package SET withdrawn=1 WHERE release_no=1")
    assert not db.execute("SELECT * FROM active_package").fetchall()
    for sql in (
        "INSERT INTO active_package VALUES(1,1)",
        "INSERT INTO active_package VALUES(1,999)",
    ):
        try:
            db.execute(sql)
        except sqlite3.IntegrityError:
            pass
        else:
            raise AssertionError(sql)
    db.execute("INSERT INTO profile VALUES('p',0,1,0,zeroblob(40))")
    db.execute("INSERT INTO scan VALUES('s',zeroblob(40),0)")
    db.execute("INSERT INTO scan_result VALUES('s','p',1,zeroblob(40))")
    db.execute("DELETE FROM scan WHERE scan_id='s'")
    assert db.execute("SELECT count(*) FROM scan_result").fetchone()[0] == 0
    assert not db.execute("PRAGMA foreign_key_check").fetchall()
    assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    db.close()
    print("OK SQLite: profile/scan FK, cascade, withdrawal, package selection and integrity")


def scalar(db, query, *args):
    return db.execute(query, args).fetchone()[0]


@contextmanager
def rejects(db, message):
    import psycopg

    try:
        with db.transaction():
            yield
    except psycopg.Error as exc:
        if message not in str(exc):
            raise
    else:
        raise AssertionError("Expected database rejection: " + message)


def review(db, actor_role, subject, digest, verdict="approve"):
    return scalar(
        db,
        """INSERT INTO meta.review(actor,capacity,subject,subject_sha256,verdict,reason)
        VALUES('design-test',%s,%s,%s,%s,'transactional test') RETURNING review_id""",
        actor_role,
        subject,
        digest,
        verdict,
    )


def check_catalog(db):
    data = json.loads((ROOT / "datasets/verified-vn/catalog.json").read_text("utf-8"))
    sku = next(p for p in data["products"] if p["gtin"] == "8934563184148")
    ev = sku["label_evidence"]
    docs = json.loads((ROOT / "datasets/verified-vn/sources.json").read_text("utf-8"))["sources"]
    doc = next(s for s in docs if s["id"] == ev["source_id"])
    source = scalar(
        db,
        """INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,
        sha256,checked_on,rights_note) VALUES('test',%s,%s,%s,%s,%s,%s,%s,'test')
        RETURNING source_id""",
        doc["id"],
        doc["sha256"],
        sku["name"],
        doc["publisher"],
        doc["url"],
        doc["sha256"],
        doc["checked_on"],
    )
    pid = "test-" + uuid.uuid4().hex
    db.execute("INSERT INTO catalog.product VALUES(%s,'VN')", (pid,))
    label = scalar(
        db,
        """INSERT INTO catalog.label(product_id,revision,brand,name,variant,pack_text,search_text)
        VALUES(%s,1,%s,%s,%s,'74 g','hao hao mi ga vang') RETURNING label_id""",
        pid,
        sku["brand"],
        sku["name"],
        sku["variant"],
    )
    db.execute(
        """INSERT INTO catalog.code(product_id,gtin,raw_code,symbology,source_id,label_id)
        VALUES(%s,%s,%s,'EAN-13',%s,%s)""",
        (pid, "0" + sku["gtin"], sku["gtin"], source, label),
    )
    assert not scalar(db, "SELECT catalog.valid_gtin14('08934563184149')")
    section = scalar(
        db,
        "INSERT INTO catalog.section(label_id,kind,coverage) VALUES(%s,'nutrition','partial') RETURNING section_id",
        label,
    )
    basis = sku["nutrition"]["basis"]
    nutrient = scalar(
        db,
        """INSERT INTO catalog.field(section_id,field_key,kind,amount,unit,basis_amount,basis_unit,status)
        VALUES(%s,'sodium','nutrient',%s,%s,%s,%s,'catalog_verified') RETURNING field_id""",
        section,
        sku["nutrition"]["values"]["sodium"],
        data["nutrient_units"]["sodium"],
        basis["value"],
        basis["unit"],
    )
    publish = """INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
                 VALUES(%s,%s,'published',%s,now()+interval '1 day')"""

    def approval():
        return review(
            db, "catalog", f"label/{label}", scalar(db, "SELECT catalog.label_digest(%s)", label)
        )

    before = approval()
    with rejects(db, "missing_label_evidence"):
        db.execute(publish, (pid, label, before))
    db.execute(
        "INSERT INTO catalog.field_evidence(field_id,source_id,locator) VALUES(%s,%s,%s)",
        (nutrient, source, f"page={ev['pdf_page']}"),
    )
    with rejects(db, "review_mismatch"):
        db.execute(publish, (pid, label, before))
    assert scalar(db, "SELECT count(*) FROM catalog.current_code WHERE product_id=%s", pid) == 0
    db.execute(publish, (pid, label, approval()))
    assert (
        scalar(
            db,
            "SELECT count(*) FROM catalog.current_code WHERE product_id=%s AND gtin=%s",
            pid,
            "0" + sku["gtin"],
        )
        == 1
    )
    assert (
        scalar(db, "SELECT amount*37/basis_amount FROM catalog.field WHERE field_id=%s", nutrient)
        == 873
    )
    with rejects(db, "label_closed"):
        db.execute(
            "INSERT INTO catalog.section(label_id,kind,coverage) VALUES(%s,'test','full')", (label,)
        )
    print(
        "OK catalog: draft, GTIN, actual label, evidence, revision fingerprint, immutable publication"
    )


def check_knowledge(db):
    from psycopg.types.json import Jsonb

    row = json.loads(
        (ROOT / "datasets/medical/rag_chunks.jsonl").read_text("utf-8").splitlines()[0]
    )
    ref = row["citations"][0]
    documents = json.loads((ROOT / "datasets/medical/sources.json").read_text("utf-8"))["sources"]
    doc = next(d for d in documents if d["id"] == ref["source_id"])
    source = scalar(
        db,
        """INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,checked_on,rights_note)
        VALUES('test-medical',%s,%s,%s,%s,%s,%s,'test') RETURNING source_id""",
        doc["id"],
        doc["version"],
        doc["title"],
        doc["issuer"],
        doc["url"],
        doc["source_checked_on"],
    )
    digest = hashlib.sha256(
        json.dumps(row, ensure_ascii=False, sort_keys=True).encode()
    ).hexdigest()
    item = scalar(
        db,
        """INSERT INTO kb.item(kind,external_id,version,topic,language,body,sha256,normalized_text)
        VALUES('chunk',%s,'1',%s,'vi',%s,%s,'di ung') RETURNING item_id""",
        row["id"],
        row["topic"],
        Jsonb(row),
        digest,
    )
    db.execute("INSERT INTO kb.citation VALUES(%s,%s,%s)", (item, source, ref["locator"]))
    approval = review(db, "editor", f"item/{item}", scalar(db, "SELECT kb.review_digest(%s)", item))
    db.execute("INSERT INTO kb.approval VALUES(%s,%s,%s)", (item, digest, approval))
    assert scalar(
        db,
        "SELECT search_vector @@ plainto_tsquery('simple','di ung') FROM kb.item WHERE item_id=%s",
        item,
    )
    number = scalar(db, "SELECT coalesce(max(release_no),0)+1 FROM kb.release")
    publisher = review(db, "publisher", f"release/{number}", digest)
    effective_at = scalar(db, "SELECT now()")
    manifest = {
        "item_ids": [item],
        "explanation_ids": [],
        "release_no": number,
        "schema_version": 1,
        "key_id": "test",
        "payload_sha256": digest,
        "effective_at": effective_at.isoformat(),
        "entries": [{"kind": "chunk", "id": row["id"], "version": "1", "hash": digest}],
    }
    db.execute(
        """INSERT INTO kb.release VALUES(%s,1,%s,%s,'test',%s,'test://object',%s,%s)""",
        (number, Jsonb(manifest), digest, b"0" * 64, effective_at, publisher),
    )
    with rejects(db, "release_manifest_mismatch"):
        db.execute("SET CONSTRAINTS ALL IMMEDIATE")
    db.execute("INSERT INTO kb.release_item VALUES(%s,%s,%s)", (number, item, approval))
    db.execute("SET CONSTRAINTS ALL IMMEDIATE")
    assert scalar(db, "SELECT release_no FROM kb.current_release") == number
    revocation = review(db, "publisher", f"release/{number}", digest, "withdraw")
    db.execute(
        "INSERT INTO kb.release_withdrawal(release_no,review_id) VALUES(%s,%s)",
        (number, revocation),
    )
    assert not scalar(
        db, "SELECT EXISTS(SELECT FROM kb.current_release WHERE release_no=%s)", number
    )
    db.execute("SET CONSTRAINTS ALL DEFERRED")
    print("OK knowledge: FTS, approval, manifest completeness, withdrawal")


def check_sync(db):
    from psycopg.types.json import Jsonb
    import base64

    account, phone, peer, profile = (uuid.uuid4() for _ in range(4))
    db.execute(
        "INSERT INTO sync.account(account_id,issuer,subject,current_epoch) VALUES(%s,'test',%s,1)",
        (account, str(account)),
    )
    db.execute("INSERT INTO sync.epoch(account_id,epoch) VALUES(%s,1)", (account,))
    prefixes = {}
    for device in (phone, peer):
        prefixes[device] = scalar(
            db,
            """INSERT INTO sync.device(account_id,device_id,box_public,sign_public,state)
            VALUES(%s,%s,%s,%s,%s) RETURNING nonce_prefix""",
            account,
            device,
            uuid.uuid4().bytes * 2,
            uuid.uuid4().bytes * 2,
            "trusted" if device == phone else "pending",
        )
        if device == peer:
            continue
        db.execute(
            """INSERT INTO sync.envelope(account_id,epoch,recipient,issuer_device,wrapped_key,signature)
            VALUES(%s,1,%s,%s,%s,%s)""",
            (account, device, phone, b"testbox", bytes(64)),
        )

    def auth(device, tenant=account):
        db.execute(
            "SELECT set_config('nutri.account_id',%s,true),set_config('nutri.device_id',%s,true)",
            (str(tenant), str(device)),
        )

    def put(device, op, base, counter, *, kind="put", epoch=1, resolves=None):
        nonce = prefixes[device].to_bytes(4, "big") + counter.to_bytes(8, "big")
        return db.execute(
            """SELECT cursor_no,outcome,head_rev FROM sync.submit(%s,%s,%s,%s,%s,1,%s,%s,%s)""",
            (op, profile, base, kind, epoch, nonce, bytes(16), resolves or []),
        ).fetchone()

    auth(phone)
    challenge = uuid.uuid4().bytes
    pairing = uuid.uuid4()
    db.execute(
        """INSERT INTO sync.pairing(account_id,pairing_id,recipient,challenge_hash,expires_at)
                  VALUES(%s,%s,%s,encode(sha256(%s),'hex'),now()+interval '5 minutes')""",
        (account, pairing, peer, challenge),
    )
    wrapped = {"wrapped_key": "YWJj", "signature": base64.b64encode(bytes(64)).decode()}
    pairing_boxes = Jsonb([{"epoch": 1, **wrapped}])
    with rejects(db, "invalid_pairing"):
        db.execute("SELECT sync.confirm_pairing(%s,%s,1,1,%s)", (pairing, b"wrong", pairing_boxes))
    db.execute("SELECT sync.confirm_pairing(%s,%s,1,1,%s)", (pairing, challenge, pairing_boxes))
    with rejects(db, "invalid_pairing"):
        db.execute("SELECT sync.confirm_pairing(%s,%s,1,2,%s)", (pairing, challenge, pairing_boxes))
    op = uuid.uuid4()
    assert put(phone, op, 0, 1) == (1, "applied", 1)
    assert put(phone, op, 0, 1) == (1, "applied", 1)
    with rejects(db, "operation_id_reused"):
        put(phone, op, 0, 2)
    auth(peer)
    branch = uuid.uuid4()
    assert put(peer, branch, 0, 1) == (2, "conflict", 1)
    auth(phone)
    assert put(phone, uuid.uuid4(), 1, 2, resolves=[branch]) == (3, "applied", 2)
    assert scalar(db, "SELECT resolved_ops FROM sync.pull(2,1)") == [branch]
    with rejects(db, "recipient_set_mismatch"):
        db.execute("SELECT sync.revoke_and_rotate(%s,1,2,'[]')", (peer,))
    boxes = Jsonb([{"recipient": str(phone), **wrapped}])
    assert scalar(db, "SELECT sync.revoke_and_rotate(%s,1,2,%s)", peer, boxes) == 2
    with rejects(db, "version_mismatch"):
        put(phone, uuid.uuid4(), 2, 3)
    auth(peer)
    with rejects(db, "device_forbidden"):
        scalar(db, "SELECT count(*) FROM sync.pull(0,20)")
    with rejects(db, "device_forbidden"):
        put(peer, uuid.uuid4(), 2, 2)
    auth(phone, uuid.uuid4())
    with rejects(db, "device_forbidden"):
        scalar(db, "SELECT count(*) FROM sync.pull(0,20)")
    auth(phone)
    assert put(phone, uuid.uuid4(), 2, 4, epoch=2, kind="delete") == (4, "applied", 3)
    with rejects(db, "profile_deleted"):
        put(phone, uuid.uuid4(), 1, 5, epoch=2)
    assert scalar(db, "SELECT count(*) FROM sync.pull(0,20)") == 4
    print(
        "OK sync: pairing, replay, changed op, conflict, resolution, rotation rollback, account/device isolation, tombstone"
    )


def check_web_admin(db):
    digest = "a" * 64
    pid = "admin-test-" + uuid.uuid4().hex
    db.execute("INSERT INTO catalog.product VALUES(%s,'VN')", (pid,))
    label = scalar(
        db,
        """INSERT INTO catalog.label(product_id,revision,brand,name,variant,pack_text,search_text)
           VALUES(%s,1,'Test','Test','Test','74 g','test') RETURNING label_id""",
        pid,
    )
    event = scalar(
        db,
        """INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,resource_type,
             resource_id,outcome,reason_code)
           VALUES(%s,'test','staff','catalog.discard_label','label',%s,'succeeded','test')
           RETURNING event_id""",
        uuid.uuid4(),
        str(label),
    )
    db.execute(
        "INSERT INTO catalog.discarded_label(label_id,audit_event_id) VALUES(%s,%s)", (label, event)
    )
    with rejects(db, "immutable_snapshot: audit_event"):
        db.execute("UPDATE admin.audit_event SET outcome='failed' WHERE event_id=%s", (event,))
    with rejects(db, "label_discarded"):
        db.execute(
            "INSERT INTO catalog.section(label_id,kind,coverage) VALUES(%s,'nutrition','full')",
            (label,),
        )
    with rejects(db, "label_discarded"):
        db.execute(
            """INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
               VALUES(%s,%s,'published',0,now())""",
            (pid, label),
        )

    upload = uuid.uuid4()
    db.execute(
        """INSERT INTO admin.dataset_upload(upload_id,dataset_key,adapter_version,sha256,
             object_key,object_bytes,actor_issuer,actor_subject)
           VALUES(%s,'medical','v1',%s,'staging/test',1,'test','staff')""",
        (upload, digest),
    )
    batch = scalar(
        db,
        "INSERT INTO meta.import_batch(dataset,manifest_hash) VALUES('medical',%s) RETURNING batch_id",
        digest,
    )
    import_sql = "UPDATE admin.dataset_upload SET state='imported',batch_id=%s WHERE upload_id=%s"
    with rejects(db, "invalid_upload_transition"):
        db.execute(import_sql, (batch, upload))
    db.execute("UPDATE admin.dataset_upload SET state='validating' WHERE upload_id=%s", (upload,))
    db.execute("UPDATE admin.dataset_upload SET state='validated' WHERE upload_id=%s", (upload,))
    db.execute(import_sql, (batch, upload))
    assert (
        scalar(db, "SELECT batch_id FROM admin.dataset_upload WHERE upload_id=%s", upload) == batch
    )

    subject = scalar(db, "SELECT subject FROM sync.account WHERE issuer='test' LIMIT 1")
    summary = db.execute("SELECT * FROM admin.device_summary(%s,%s)", ("test", subject))
    assert [column.name for column in summary.description] == [
        "account_id",
        "device_id",
        "state",
        "added_at",
        "revoked_at",
    ]
    assert {row[2] for row in summary} == {"trusted", "revoked"}
    assert scalar(db, "SELECT count(*) FROM admin.device_summary('wrong-issuer',%s)", subject) == 0
    print("OK Web Admin: audit, discarded draft, upload state, support metadata")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--postgres",
        action="store_true",
        help="also run PostgreSQL tests using libpq PG* environment",
    )
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Run without -O to enable assertions")
    check_device()
    if args.postgres:
        import psycopg

        with psycopg.connect("") as db:
            with db.transaction(force_rollback=True):
                check_catalog(db)
                check_knowledge(db)
                check_sync(db)
                check_web_admin(db)
                db.execute("SET CONSTRAINTS ALL IMMEDIATE")


if __name__ == "__main__":
    main()
