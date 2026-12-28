"""PostgreSQL leased worker. Context is pinned at enqueue; no approval/release writes."""
import argparse
from contextlib import contextmanager
import time
import uuid

import psycopg2

from .bundle import canonical, sha
from .rag import ChatAdapter, RagError, RagSettings, retrieve


class RagWorker:
    def __init__(self, dsn: str, settings: RagSettings, adapter=None):
        self.dsn, self.settings = dsn, settings
        self.adapter = adapter or ChatAdapter(settings)

    @contextmanager
    def connection(self):
        conn = psycopg2.connect(self.dsn)
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def enqueue(self, rule_id: int, query: str) -> int:
        with self.connection() as conn, conn.cursor() as cur:
            chunks = retrieve(cur, rule_id, query)
            if not chunks:
                raise RagError("no_eligible_context")
            cur.execute("SELECT version FROM kb.current_item WHERE item_id=%s", (rule_id,))
            version = cur.fetchone()[0]
            cfg = self.settings
            digest = sha(canonical({"rule": [rule_id, version], "chunks": chunks,
                                   "host": cfg.host_alias, "model": cfg.model, "prompt": cfg.prompt_version}))
            cur.execute("""INSERT INTO kb.job(input_hash,rule_id,host_alias,model,prompt_version,state)
                VALUES(%s,%s,%s,%s,%s,'queued') ON CONFLICT(input_hash) DO NOTHING RETURNING job_id""",
                        (digest, rule_id, cfg.host_alias, cfg.model, cfg.prompt_version))
            inserted = cur.fetchone()
            if not inserted:
                cur.execute("SELECT job_id FROM kb.job WHERE input_hash=%s", (digest,))
                return cur.fetchone()[0]
            job = inserted[0]
            for rank, chunk in enumerate(chunks, 1):
                cur.execute("INSERT INTO kb.context_chunk(job_id,chunk_id,rank_no) VALUES(%s,%s,%s)", (job, chunk["chunk_id"], rank))
            return job

    def claim(self):
        cfg = self.settings
        with self.connection() as conn, conn.cursor() as cur:
            cur.execute("""UPDATE kb.job SET state='failed',lease_token=NULL,lease_until=NULL,error_code='attempts_exhausted'
                WHERE host_alias=%s AND model=%s AND prompt_version=%s
                AND state='running' AND lease_until<clock_timestamp() AND attempts >= %s""",
                        (cfg.host_alias, cfg.model, cfg.prompt_version, cfg.max_attempts))
            cur.execute("""SELECT job_id FROM kb.job WHERE host_alias=%s AND model=%s AND prompt_version=%s
                AND attempts<%s AND (state='queued' OR (state='running' AND lease_until<clock_timestamp()))
                ORDER BY queued_at,job_id FOR UPDATE SKIP LOCKED LIMIT 1""",
                        (cfg.host_alias, cfg.model, cfg.prompt_version, cfg.max_attempts))
            row = cur.fetchone()
            if not row:
                return None
            token = str(uuid.uuid4())
            cur.execute("""UPDATE kb.job SET state='running',attempts=attempts+1,lease_token=%s,
                lease_until=clock_timestamp()+(%s * interval '1 second'),error_code=NULL WHERE job_id=%s""",
                        (token, cfg.timeout_seconds + 30, row[0]))
            return row[0], token

    def claim_job(self, job_id: int):
        cfg = self.settings
        with self.connection() as conn, conn.cursor() as cur:
            cur.execute("""SELECT job_id FROM kb.job WHERE job_id=%s
                AND attempts<%s AND (state='queued' OR (state='running' AND lease_until<clock_timestamp()))
                FOR UPDATE SKIP LOCKED""",
                        (job_id, cfg.max_attempts))
            row = cur.fetchone()
            if not row:
                return None
            token = str(uuid.uuid4())
            cur.execute("""UPDATE kb.job SET state='running',attempts=attempts+1,lease_token=%s,
                lease_until=clock_timestamp()+(%s * interval '1 second'),error_code=NULL WHERE job_id=%s""",
                        (token, cfg.timeout_seconds + 30, row[0]))
            return row[0], token

    def _execute_claimed(self, job: int, token: str) -> bool:
        draft, error = None, None
        try:
            with self.connection() as conn, conn.cursor() as cur:
                cur.execute("""SELECT r.topic FROM kb.job j JOIN kb.current_item r ON r.item_id=j.rule_id WHERE j.job_id=%s""", (job,))
                row = cur.fetchone()
                if not row:
                    raise RagError("rule_withdrawn")
                topic = row[0]
                cur.execute("""SELECT c.item_id,c.external_id,c.version,c.body->>'text' FROM kb.context_chunk x
                    JOIN kb.current_item c ON c.item_id=x.chunk_id WHERE x.job_id=%s ORDER BY rank_no""", (job,))
                chunks = [{"chunk_id": r[0], "source_id": r[1], "version": r[2], "text": r[3]} for r in cur.fetchall()]
                cur.execute("SELECT count(*) FROM kb.context_chunk WHERE job_id=%s", (job,))
                if not chunks or len(chunks) != cur.fetchone()[0]:
                    raise RagError("context_withdrawn")
            draft = self.adapter.generate(topic, chunks)
        except RagError as exc:
            error = exc
        with self.connection() as conn, conn.cursor() as cur:
            cur.execute("""SELECT attempts FROM kb.job WHERE job_id=%s AND lease_token=%s AND state='running'
                AND lease_until>clock_timestamp() FOR UPDATE""", (job, token))
            row = cur.fetchone()
            if not row:
                return True  # A stale worker must not commit either output or failure.
            if draft:
                cur.execute("""SELECT EXISTS(SELECT 1 FROM kb.current_item r JOIN kb.job j ON j.rule_id=r.item_id WHERE j.job_id=%s)""", (job,))
                if not cur.fetchone()[0]:
                    error, draft = RagError("rule_withdrawn"), None
            if draft:
                cur.execute("""SELECT count(*) FROM kb.context_chunk x JOIN kb.current_item c ON c.item_id=x.chunk_id WHERE x.job_id=%s""", (job,))
                if cur.fetchone()[0] != len(chunks):
                    error, draft = RagError("context_withdrawn"), None
            if draft:
                content = draft.explanation
                cur.execute("INSERT INTO kb.explanation(job_id,content,content_hash) VALUES(%s,%s,%s)", (job, content, sha(content.encode())))
                for chunk in chunks:
                    if chunk["source_id"] in draft.source_ids:
                        cur.execute("INSERT INTO kb.explanation_citation(job_id,chunk_id) VALUES(%s,%s)", (job, chunk["chunk_id"]))
                state, code = 'review', None
            else:
                state = 'queued' if error.retryable and row[0] < self.settings.max_attempts else 'failed'
                code = error.code
            cur.execute("UPDATE kb.job SET state=%s,error_code=%s,lease_token=NULL,lease_until=NULL WHERE job_id=%s", (state, code, job))
        return True

    def run_once(self) -> bool:
        claimed = self.claim()
        if not claimed:
            return False
        job, token = claimed
        return self._execute_claimed(job, token)

    def run_job(self, job_id: int) -> bool:
        claimed = self.claim_job(job_id)
        if not claimed:
            return False
        job, token = claimed
        return self._execute_claimed(job, token)


def main():
    import os
    from dotenv import dotenv_values
    from backend.identity.config import IdentitySettings
    parser = argparse.ArgumentParser()
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--enqueue-rule', type=int)
    parser.add_argument('--query', default='')
    args = parser.parse_args()
    env_file = dotenv_values('.env')
    dsn = (
        os.environ.get('NUTRIGUARD_DATABASE_DSN')
        or env_file.get('NUTRIGUARD_DATABASE_DSN')
        or os.environ.get('KB03_DATABASE_DSN')
        or env_file.get('KB03_DATABASE_DSN')
    )
    if not dsn:
        parser.error('NUTRIGUARD_DATABASE_DSN or KB03_DATABASE_DSN required')
    worker = RagWorker(dsn, RagSettings(_env_file='.env'))
    if args.enqueue_rule:
        print(worker.enqueue(args.enqueue_rule, args.query))
        return
    while True:
        worked = worker.run_once()
        if args.once:
            return
        if not worked:
            time.sleep(1)


if __name__ == '__main__':
    main()
