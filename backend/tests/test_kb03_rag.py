"""KB-03 host boundary tests; transport never receives private fields."""
import json

import httpx
import pytest

from backend.knowledge.rag import ChatAdapter, RagError, RagSettings


@pytest.mark.parametrize('base', ['https://host.test/v1', 'https://other.test/api/vendor/v1/'])
def test_prefix_and_public_payload(base):
    def respond(request):
        assert request.url.path == base.rstrip('/').split('.test')[1] + '/chat/completions'
        body = json.loads(request.content)
        assert body['model'] == 'test-model'
        assert 'private-profile' not in request.content.decode()
        return httpx.Response(200, json={'choices': [{'message': {'content': json.dumps({'explanation': 'Nguồn công khai.', 'source_ids': ['chunk-1']})}}]})
    adapter = ChatAdapter(RagSettings(base_url=base, model='test-model'), httpx.MockTransport(respond))
    assert adapter.generate('sodium', [{'source_id': 'chunk-1', 'version': '1', 'text': 'Nhãn', 'profile': 'private-profile'}]).source_ids == ['chunk-1']


@pytest.mark.parametrize('value,code', [
    ({'answer':'bad'}, 'invalid_output'),
    ({'explanation':'bad','source_ids':['invented']}, 'invalid_citation'),
    ({'explanation':' ','source_ids':['chunk-1']}, 'invalid_output'),
])
def test_bad_output(value, code):
    adapter = ChatAdapter(RagSettings(), httpx.MockTransport(lambda request: httpx.Response(200,
        json={'choices':[{'message':{'content':json.dumps(value)}}]})))
    with pytest.raises(RagError) as exc:
        adapter.generate('sodium', [{'source_id':'chunk-1','version':'1','text':'source'}])
    assert exc.value.code == code


@pytest.mark.parametrize('status,code,retry', [(401,'host_auth',False),(429,'host_unavailable',True),(500,'host_unavailable',True)])
def test_host_failure(status, code, retry):
    adapter = ChatAdapter(RagSettings(), httpx.MockTransport(lambda request: httpx.Response(status)))
    with pytest.raises(RagError) as exc:
        adapter.generate('sodium', [])
    assert (exc.value.code, exc.value.retryable) == (code,retry)


def test_timeout():
    def timeout(request):
        raise httpx.ReadTimeout('secret must not escape')
    with pytest.raises(RagError) as exc:
        ChatAdapter(RagSettings(), httpx.MockTransport(timeout)).generate('sodium', [])
    assert str(exc.value) == 'host_timeout'


def test_api_service_error_contract():
    from backend.tests.test_id01_auth import _build_test_env, _login_admin
    client,_,_,app=_build_test_env()
    app.state.identity_settings.database_dsn=None
    csrf,_=_login_admin(client,subject='reviewer',username='reviewer',roles=['knowledge_reviewer'])
    for path in ['/rag/jobs','/rag/jobs/1']:
        response=client.get('/v1/admin'+path)
        assert response.status_code==503
        assert response.json()['code']=='SERVICE_UNAVAILABLE'
    response=client.post('/v1/admin/rag/jobs/1/retry',headers={'X-CSRF-Token':csrf})
    assert response.status_code==503 and response.json()['reason_code']=='postgres_required'


def test_vilao_chat_adapter_config_and_fenced_json():
    captured = {}

    def respond(request):
        captured['url'] = str(request.url)
        captured['auth'] = request.headers.get('Authorization')
        captured['body'] = json.loads(request.content)
        fenced = '```json\n{"explanation": "Giải thích từ nguồn công khai.", "source_ids": ["chunk-1"]}\n```'
        return httpx.Response(200, json={'choices': [{'message': {'content': fenced}}]})

    settings = RagSettings(
        base_url='https://api.vilao.ai/v1',
        model='gpt-4o',
        api_key='sk-test-key',
        max_tokens=1024,
    )
    draft = ChatAdapter(settings, httpx.MockTransport(respond)).generate(
        'sodium',
        [{'source_id': 'chunk-1', 'version': '1', 'text': 'Giới hạn natri.'}],
    )
    assert captured['url'] == 'https://api.vilao.ai/v1/chat/completions'
    assert captured['auth'] == 'Bearer sk-test-key'
    assert captured['body']['model'] == 'gpt-4o'
    assert captured['body']['max_tokens'] == 1024
    assert draft.explanation == 'Giải thích từ nguồn công khai.'
    assert draft.source_ids == ['chunk-1']


def test_create_rag_job_requires_real_api_key(monkeypatch):
    from backend.tests.test_id01_auth import _build_test_env, _login_admin

    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = 'postgresql://ng_app:x@127.0.0.1:55433/ng_catalog'
    monkeypatch.setenv('LLM_API_KEY', 'sk-your-api-key')
    csrf, _ = _login_admin(client, subject='reviewer', username='reviewer', roles=['knowledge_reviewer'])
    response = client.post(
        '/v1/admin/rag/jobs',
        headers={'X-CSRF-Token': csrf},
        json={'rule_id': 3053, 'query': '', 'run_now': True},
    )
    assert response.status_code == 400
    assert response.json()['reason_code'] == 'llm_api_key_missing'
