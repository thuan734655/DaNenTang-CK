"""Reproducible 6+69 retrieval benchmark on an explicitly disposable PostgreSQL DB.

Approvals here are test-only, not clinical approval. Expected IDs never enter retrieval.
"""
import argparse
import json
from pathlib import Path
import time
import math
import statistics
from datetime import datetime, timezone

import psycopg2
from psycopg2.extras import Json

from .bundle import canonical, sha
from .rag import retrieve

ROOT = Path(__file__).resolve().parents[2]


def insert(cur, source, kind, identifier, body, topic, version='1', approve=True):
    digest = sha(canonical(body))
    cur.execute('''INSERT INTO kb.item(kind,external_id,version,topic,language,body,sha256,normalized_text)
        VALUES(%s,%s,%s,%s,%s,%s,%s,%s) RETURNING item_id''',
        (kind, identifier, version, topic, body.get('language','vi'), Json(body), digest, body.get('text','fixture rule')))
    item = cur.fetchone()[0]
    cur.execute("INSERT INTO kb.citation VALUES(%s,%s,'benchmark fixture')", (item,source))
    if approve:
        cur.execute('''INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
            VALUES('kb03-benchmark',%s,'approve',%s,kb.review_digest(%s),'TEST ONLY; not clinical approval')
            RETURNING review_id''', ('clinical' if kind=='rule' else 'editor', 'item/'+str(item), item))
        review = cur.fetchone()[0]
        cur.execute('INSERT INTO kb.approval VALUES(%s,%s,%s)', (item,digest,review))
    return item


def run(dsn, output: Path):
    connection = psycopg2.connect(dsn)
    result = {'method': 'PostgreSQL FTS OR lexemes, top-5; no links seeded from answers',
        'measured_at_utc': datetime.now(timezone.utc).isoformat(),
        'benchmark_sha256': sha(Path(__file__).read_bytes()),
        'scope_policy': 'Test rule per topic explicitly allows all populations present in that topic. '
            'Missing demo population gets benchmark-demo. This measures broad-topic retrieval, not clinical scope approval.',
        'k': 5, 'corpus_hashes': {}, 'suites': {}}
    try:
        with connection, connection.cursor() as cur:
            cur.execute('DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE')
            for path in sorted((ROOT/'database/postgresql').glob('[0-9]*_*.sql')):
                cur.execute(path.read_text(encoding='utf-8'))
            cur.execute('SELECT version()')
            result['postgres'] = cur.fetchone()[0]
            for suite in ('demo','medical'):
                corpus_path = ROOT/('datasets/demo/rag/chunks.json' if suite=='demo' else 'datasets/medical/rag_chunks.jsonl')
                cases_path = ROOT/('datasets/demo/rag/cases.json' if suite=='demo' else 'datasets/medical/retrieval_cases.json')
                raw = corpus_path.read_bytes()
                result['corpus_hashes'][suite] = {'chunks': sha(raw), 'cases': sha(cases_path.read_bytes())}
                corpus = json.loads(raw) if suite=='demo' else [json.loads(line) for line in raw.splitlines() if line.strip()]
                cases_doc = json.loads(cases_path.read_bytes())
                cases = cases_doc['retrieval' if suite=='demo' else 'cases']
                cur.execute('''INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,checked_on,rights_note)
                    VALUES('benchmark',%s,'1','TEST corpus','KB03','https://example.test',CURRENT_DATE,'TEST ONLY') RETURNING source_id''', (suite,))
                source = cur.fetchone()[0]
                topics = {c['topic'] for c in cases}
                rules, forbidden, topic_scopes, forbidden_versions = {}, set(), {}, set()
                for topic in sorted(topics):
                    populations = sorted({c.get('population','benchmark-demo') for c in corpus if c['topic']==topic}) or ['benchmark-demo']
                    topic_scopes[topic] = sorted({c['source_scope'] for c in corpus if c['topic']==topic}) or ['benchmark-empty']
                    rule = {'population':populations[0], 'allowed_populations':populations, 'source_scopes': topic_scopes[topic],
                        'rule_type':'presence','metric':'reference','required_inputs':[], 'effect_level':'YELLOW', 'source_ids':['fixture']}
                    rules[topic] = insert(cur,source,'rule',suite+':'+topic,rule,topic)
                for chunk in corpus:
                    body = {**chunk, 'population':chunk.get('population','benchmark-demo')}
                    # Original source_scope/text/IDs/language/population retained.
                    approved = chunk.get('status') in {'approved_fixture','source_checked_reference'}
                    if approved:
                        insert(cur,source,'chunk',chunk['id'],{**body,'text':'obsolete snapshot '+body['text']},
                               chunk['topic'],version='benchmark-old')
                        forbidden_versions.add((chunk['id'],'benchmark-old'))
                    insert(cur,source,'chunk',chunk['id'],body,chunk['topic'],str(chunk.get('version',1)),approved)
                    if not approved:
                        forbidden.add(chunk['id'])
                for topic in sorted(topics):
                    for negative in ('draft','wrong-population','wrong-language','wrong-scope','withdrawn'):
                        identifier = suite+':negative:'+topic+':'+negative
                        body = {'text':' '.join(c.get('query',c.get('query_vi','')) for c in cases if c['topic']==topic),
                            'population': 'outside-scope' if negative=='wrong-population' else
                                next(c.get('population','benchmark-demo') for c in corpus if c['topic']==topic) if any(c['topic']==topic for c in corpus) else 'benchmark-demo',
                            'language':'en' if negative=='wrong-language' else 'vi',
                            'source_scope':'outside' if negative=='wrong-scope' else topic_scopes[topic][0]}
                        negative_id=insert(cur,source,'chunk',identifier,body,topic,approve=negative!='draft')
                        if negative=='withdrawn':
                            cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
                                VALUES('benchmark','editor','withdraw',%s,kb.review_digest(%s),'TEST ONLY') RETURNING review_id""",
                                ('item/'+str(negative_id),negative_id))
                            cur.execute('INSERT INTO kb.item_withdrawal(item_id,review_id) VALUES(%s,%s)',(negative_id,cur.fetchone()[0]))
                        forbidden.add(identifier)
                rows=[]
                for case in cases:
                    started=time.perf_counter()
                    found=retrieve(cur,rules[case['topic']],case.get('query',case.get('query_vi','')),5)
                    elapsed=(time.perf_counter()-started)*1000
                    actual=[c['source_id'] for c in found]
                    expected=case.get('must_retrieve_any',case.get('must_find',[]))
                    missing = [identifier for identifier in expected if identifier not in actual]
                    expected_ok = bool(set(expected)&set(actual)) if 'must_retrieve_any' in case and expected else not missing
                    if not expected:
                        expected_ok = not actual
                    leaked=sorted(set(actual)&(forbidden|set(case.get('must_exclude',[]))))
                    leaked += [c['source_id']+'@'+c['version'] for c in found if (c['source_id'],c['version']) in forbidden_versions]
                    rows.append({'id':case['id'],'query':case.get('query',case.get('query_vi','')),
                        'expected':expected,'top_k':found,'missing_expected':missing,'forbidden_found':leaked,
                        'passed':expected_ok and not leaked,'latency_ms':round(elapsed,3),
                        'reject_behavior':case.get('reject_behavior'),
                        'content_review_evaluated':False})
                latencies=sorted(r['latency_ms'] for r in rows)
                result['suites'][suite]={'cases':rows,'total':len(rows),'passed':sum(r['passed'] for r in rows),
                    'missing_source_cases':[r['id'] for r in rows if not r['passed'] and not r['forbidden_found']],
                    'forbidden_cases':[r['id'] for r in rows if r['forbidden_found']],
                    'median_ms':round(statistics.median(latencies),3),'p95_ms':latencies[math.ceil(len(latencies)*.95)-1]}
        output.parent.mkdir(parents=True,exist_ok=True)
        output.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
        print(json.dumps({s:{k:v for k,v in r.items() if k!='cases'} for s,r in result['suites'].items()},ensure_ascii=False))
    finally:
        connection.close()


def main():
    import os
    parser=argparse.ArgumentParser()
    parser.add_argument('--reset-test-db',action='store_true',required=True,
                        help='Required acknowledgment: drops app schemas in KB03_BENCHMARK_DSN')
    parser.add_argument('--output',type=Path,default=Path('docs/evidence/KB-03-retrieval-results.json'))
    args=parser.parse_args()
    dsn=os.environ.get('KB03_BENCHMARK_DSN')
    if not dsn:
        parser.error('KB03_BENCHMARK_DSN required (disposable database only)')
    run(dsn,args.output)


if __name__=='__main__':
    main()
