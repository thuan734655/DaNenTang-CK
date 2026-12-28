"""Disposable PostgreSQL integration: context, queue, retry and lease fencing."""
import os
from pathlib import Path
from uuid import uuid4

import pytest

from backend.knowledge.rag import Draft, RagError, RagSettings, retrieve
from backend.knowledge.worker import RagWorker


def test_worker_postgres():
    dsn = os.environ.get('KB03_TEST_DSN')
    if not dsn:
        pytest.skip('KB03_TEST_DSN requires disposable database')
    import psycopg2
    from psycopg2.extras import Json
    root = Path(__file__).resolve().parents[2]
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute('DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE')
        for file in sorted((root/'database/postgresql').glob('[0-9]*_*.sql')):
            cur.execute(file.read_text(encoding='utf-8'))
        cur.execute("SELECT kb.fold_vi('ĐẬU PHỘNG')")
        assert cur.fetchone()[0] == 'dau phong'
        cur.execute("""INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,checked_on,rights_note)
          VALUES('test','s','1','source','test','https://example.test',CURRENT_DATE,'fixture') RETURNING source_id""")
        source = cur.fetchone()[0]
        ids=[]
        for kind, identifier, population in [('chunk','good','adults'),('chunk','draft','adults'),('chunk','wrong-scope','children'),('rule','rule','adults')]:
            body={'text':'Natri khẩu phần', 'population':population, 'rule_type':'presence','metric':'sodium',
                  'required_inputs':[], 'effect_level':'RED','source_ids':['s']}
            cur.execute("""INSERT INTO kb.item(kind,external_id,version,topic,language,body,sha256,normalized_text)
              VALUES(%s,%s,'1','sodium','vi',%s,%s,'Natri khẩu phần') RETURNING item_id""",(kind,identifier,Json(body),'a'*64))
            item=cur.fetchone()[0]; ids.append(item)
            cur.execute("INSERT INTO kb.citation VALUES(%s,%s,'fixture')",(item,source))
            if identifier!='draft':
                capacity='clinical' if kind=='rule' else 'editor'
                cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
                    VALUES('test',%s,'approve',%s,kb.review_digest(%s),'fixture') RETURNING review_id""",(capacity,'item/'+str(item),item))
                cur.execute('INSERT INTO kb.approval VALUES(%s,%s,%s)',(item,'a'*64,cur.fetchone()[0]))
        assert [c['source_id'] for c in retrieve(cur,ids[-1],'natri khau phan')] == ['good']
        assert retrieve(cur,ids[-1],'') == []
        assert retrieve(cur,ids[-1],'!!!') == []
        # A newer approval is selected even when its version sorts below the old one.
        from backend.knowledge.benchmark import insert
        good_body={'text':'Natri mới','population':'adults','source_scope':'allowed','language':'vi'}
        newest=insert(cur,source,'chunk','good',good_body,'sodium',version='0-new')
        assert [c['version'] for c in retrieve(cur,ids[-1],'natri')] == ['0-new']
        rule_body={'population':'adults','source_scopes':['allowed'],'rule_type':'presence','metric':'sodium',
                   'required_inputs':[],'effect_level':'YELLOW','source_ids':['s']}
        scoped_rule=insert(cur,source,'rule','scoped',rule_body,'sodium')
        insert(cur,source,'chunk','out-of-scope',{**good_body,'source_scope':'other'},'sodium')
        assert [c['source_id'] for c in retrieve(cur,scoped_rule,'natri')] == ['good']
        # Link-only behavior on empty queries, including punctuation without lexemes.
        # Unapproved rule while constructing its references, then approve after links.
        linked=insert(cur,source,'rule','linked',rule_body,'sodium',approve=False)
        cur.execute("INSERT INTO kb.link VALUES(%s,'requires',%s)",(linked,newest))
        cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
          VALUES('test','clinical','approve',%s,kb.review_digest(%s),'fixture') RETURNING review_id""",('item/'+str(linked),linked))
        review=cur.fetchone()[0]
        cur.execute('SELECT sha256 FROM kb.item WHERE item_id=%s',(linked,))
        cur.execute('INSERT INTO kb.approval VALUES(%s,%s,%s)',(linked,cur.fetchone()[0],review))
        assert [c['chunk_id'] for c in retrieve(cur,linked,'!!!')] == [newest]
    class Adapter:
        def generate(self, topic, chunks):
            return Draft(explanation='Bản nháp công khai.',source_ids=['good'])
    # Use scoped rule so deliberate negative fixtures are not eligible for this job.
    worker=RagWorker(dsn,RagSettings(),Adapter())
    job=worker.enqueue(scoped_rule,'natri khau phan')
    assert worker.enqueue(scoped_rule,'natri khau phan')==job
    assert worker.run_once()
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute('SELECT state FROM kb.job WHERE job_id=%s',(job,)); assert cur.fetchone()[0]=='review'
        cur.execute('SELECT count(*) FROM kb.explanation_citation WHERE job_id=%s',(job,)); assert cur.fetchone()[0]==1
        cur.execute('SELECT count(*) FROM kb.release'); assert cur.fetchone()[0]==0
    from backend.tests.test_id01_auth import _build_test_env, _login_admin
    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn=dsn
    base='/v1/admin/rag/jobs/' + str(job)
    assert client.get(base).status_code==401
    csrf,_=_login_admin(client,subject='reviewer',username='reviewer',roles=['knowledge_reviewer'])
    detail=client.get(base)
    assert detail.status_code==200,detail.text
    payload=detail.json()
    assert payload['context_chunks'][0]['version']=='0-new'
    assert payload['context_chunks'][0]['rank_no']==1
    assert payload['explanation']['source_ids']==['good']
    assert payload['citations'][0]['external_id']=='good'
    assert 'lease_token' not in payload
    assert client.get('/v1/admin/rag/jobs/999999').json()['code']=='NOT_FOUND'
    assert client.post(base+'/retry',headers={'X-CSRF-Token':csrf}).json()['code']=='VERSION_CONFLICT'
    assert client.post('/v1/admin/rag/jobs/999999/retry',headers={'X-CSRF-Token':csrf}).status_code==404
    client.cookies.clear()
    _login_admin(client,subject='catalog',username='catalog',roles=['catalog_editor'])
    assert client.get(base).status_code==403
    class Failing:
        def generate(self, topic, chunks):
            raise RagError('host_timeout', True)
    retry=RagWorker(dsn,RagSettings(prompt_version='retry',max_attempts=2),Failing())
    retry_job=retry.enqueue(ids[-1],'natri')
    assert retry.run_once() and retry.run_once()
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute('SELECT state,attempts,error_code FROM kb.job WHERE job_id=%s',(retry_job,))
        assert cur.fetchone()==('failed',2,'host_timeout')
    class Stale:
        def generate(self, topic, chunks):
            with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
                cur.execute("UPDATE kb.job SET lease_token=%s WHERE prompt_version='stale'",(str(uuid4()),))
            return Draft(explanation='Old worker',source_ids=['good'])
    stale=RagWorker(dsn,RagSettings(prompt_version='stale'),Stale())
    stale_job=stale.enqueue(ids[-1],'natri')
    assert stale.run_once()
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute('SELECT count(*) FROM kb.explanation WHERE job_id=%s',(stale_job,))
        assert cur.fetchone()[0]==0
