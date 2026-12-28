"""CAT-04: exercise the real ng_app privileges inside a rolled-back transaction."""
import os
from contextlib import closing, contextmanager
from uuid import uuid4

import psycopg2
import pytest

from backend.admin import products
from backend.tests.test_id01_auth import _build_test_env, _login_admin

BASE = "/v1/admin/products"
DRAFT = dict(expected_revision=1, reason="Changed source", gtin="02000000000992",
             name="Bánh thử", brand="Test", variant="Gạo", pack="200 g",
             basis_amount="100", basis_unit="g", basis_kind="per_100_g",
             source_url="https://example.org/test.pdf", issuer="Example", page=3, area="x=20 y=30",
             nutrients=[dict(key="sodium", amount="0", unit="mg", status="label_verified"),
                        dict(key="fat", amount=None, unit="g", status="missing")],
             ingredients=["rice"], allergens=[dict(key="soy",observation="contains",text="Có đậu nành")])


def login(client, role):
    token, _ = _login_admin(client, subject="staff-"+role, username="staff", roles=[role])
    return {"X-CSRF-Token":token}


@pytest.mark.parametrize("bad", [
    {"gtin":"02000000000993"}, {"basis_amount":"0"}, {"basis_unit":"mL"},
    {"nutrients":[dict(DRAFT["nutrients"][0],unit="g")]},
    {"nutrients":[dict(DRAFT["nutrients"][0],amount=None)]},
    {"source_url":"file:///a.pdf"}, {"page":0}, {"reason":"  "}, {"expected_revision":0},
])
def test_bad_draft(bad):
    client,*_ = _build_test_env()
    r=client.post(BASE+"/test/labels",headers=login(client,"catalog_editor"),json={**DRAFT,**bad})
    assert r.status_code == 422, r.text


@pytest.mark.parametrize("field,message", [
    ("basis_amount","lượng cơ sở dinh dưỡng"), ("basis_unit","đơn vị cơ sở"), ("gtin","mã GTIN")
])
def test_required_fields_in_vietnamese(field, message):
    client,*_ = _build_test_env()
    body = DRAFT.copy()
    del body[field]
    r = client.post(BASE+"/test/labels",headers=login(client,"catalog_editor"),json=body)
    assert r.status_code == 422
    assert r.json()["detail"][0]["msg"] == f"Vui lòng nhập {message}."
    assert "input" not in r.json()["detail"][0]


def test_row_error_in_vietnamese():
    client,*_ = _build_test_env()
    body = dict(DRAFT, nutrients=[dict(DRAFT["nutrients"][0],status="invalid")])
    r = client.post(BASE+"/test/labels",headers=login(client,"catalog_editor"),json=body)
    assert r.status_code == 422
    assert r.json()["detail"][0]["msg"] == "Chất dinh dưỡng dòng 1 · Trạng thái không hợp lệ."


def test_permissions():
    client,*_ = _build_test_env()
    assert client.get(BASE).status_code == 401
    login(client,"auditor")
    assert client.get(BASE).status_code == 403
    headers=login(client,"catalog_reviewer")
    assert client.post(BASE+"/test/labels",headers=headers,json=DRAFT).status_code == 403


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION")!="1",reason="needs Docker")
def test_product_lifecycle(monkeypatch, app_dsn):
    dsn = app_dsn("ng_test")
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        @contextmanager
        def tx(request):
            with conn.cursor() as c:
                yield c
        monkeypatch.setattr(products,"transaction",tx)
        client,*_=_build_test_env()
        headers=login(client,"catalog_editor")
        sku="test-"+uuid4().hex
        url=BASE+"/"+sku
        new=dict(DRAFT,product_id=sku,market="VN",expected_revision=0,sha256="a"*64)
        key={**headers,"X-Request-Id":str(uuid4())}
        first=client.post(BASE,json=new,headers=key)
        assert first.status_code==201, first.text
        assert first.json()["created_by"]=="staff-catalog_editor"
        assert client.post(BASE,json=new,headers=key).json()==first.json()
        assert client.post(BASE,json=dict(new,name="Different"),headers=key).status_code==409
        assert client.get(BASE,params=dict(q=new["gtin"],market="VN",status="draft")).json()["items"][0]["product_id"]==sku
        page=client.get(BASE+"?limit=1").json()
        assert page["next_cursor"]
        assert client.get(BASE,params={"cursor":page["next_cursor"]}).json()["items"][0]["product_id"]!=page["items"][0]["product_id"]
        replaced=dict(DRAFT,name="Bánh mới",source_url="https://example.org/copy.pdf",sha256="a"*64)
        assert client.post(url+"/labels",json=replaced,headers=headers).status_code==422
        updated=client.post(url+"/labels",json=dict(replaced,confirm_same_document=True),headers=headers)
        assert updated.status_code==200,updated.text
        assert client.post(url+"/labels",json=DRAFT,headers=headers).status_code==409
        versions=client.get(url).json()["versions"]
        assert [v["revision"] for v in versions]==[2,1]
        assert versions[1]["name"]==new["name"]
        fields=versions[0]["fields"]
        assert fields[0]["amount"]=="0" and fields[1]["amount"] is None
        assert fields[-1]["observation"]=="contains"
        source=fields[0]["evidence"][0]
        assert source["locator"]=="pdf_page=3" and source["details"]["area"]==new["area"]
        label=versions[0]["label_id"]
        endpoint=f"/v1/admin/labels/{label}"
        reason={"reason":"duplicate","expected_revision":2}
        assert client.post(endpoint+"/discard",json=reason,headers=headers).status_code==200
        assert client.post(endpoint+"/discard",json=reason,headers=headers).status_code==409
        assert client.post(url+"/labels",json=dict(DRAFT,expected_revision=2),headers=headers).status_code==409
        assert client.get(url).json()["versions"][0]["discard_reason"]=="duplicate"
        active = client.get(BASE,params=dict(q=sku,status="draft")).json()["items"]
        assert [r["revision"] for r in active] == [1]
        third=client.post(url+"/labels",json=dict(DRAFT,name="Bản thứ ba"),headers=headers)
        assert third.status_code==200 and third.json()["revision"]==3
        assert client.post(url+"/labels",json=DRAFT,headers=headers).status_code==409
        versions=client.get(url).json()["versions"]
        assert [(v["revision"],v["status"]) for v in versions]==[(3,"draft"),(2,"discarded"),(1,"draft")]
        assert versions[0]["details"]["base_revision"]==1
        assert versions[1]["source_url"]==replaced["source_url"]
        assert versions[2]["name"]==DRAFT["name"]
        reviewer=login(client,"catalog_reviewer")
        assert client.post(endpoint+"/reviews",json={"verdict":"approved","reason":"check",
            "expected_revision":2,"expected_publication_id":None,"fingerprint":versions[1]["fingerprint"],
            "verify_until":"2099-01-01T00:00:00Z"},headers=reviewer).status_code==409
        cur.execute("SELECT count(*) FROM catalog.current_code WHERE product_id=%s",(sku,))
        assert cur.fetchone()==(0,)
        cur.execute("SELECT action FROM admin.audit_event WHERE resource_id=%s AND action='catalog.discard_label'",(str(label),))
        assert cur.fetchone()==("catalog.discard_label",)
        with pytest.raises(psycopg2.errors.RaiseException, match="label_discarded"):
            cur.execute("INSERT INTO catalog.section(label_id,kind,coverage) VALUES (%s,'extra','partial')",(label,))


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION")!="1",reason="needs Docker")
@pytest.mark.parametrize("status",["catalog_verified","reconciled"])
def test_preserve_only_unchanged_verified_data(monkeypatch, status, app_dsn):
    dsn = app_dsn("ng_test")
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        @contextmanager
        def tx(request):
            with conn.cursor() as c:
                yield c
        monkeypatch.setattr(products,"transaction",tx)
        client,*_=_build_test_env()
        headers=login(client,"catalog_editor")
        sku="qa-"+uuid4().hex
        path=BASE+"/"+sku
        row=dict(key="protein",amount="20",unit="g",status=status)
        draft=dict(DRAFT,nutrients=[*DRAFT["nutrients"],row])
        new=dict(DRAFT,product_id=sku,market="VN",expected_revision=0)
        assert client.post(BASE,json=dict(new,nutrients=[row]),headers=headers).status_code==422
        label=client.post(BASE,json=new,headers=headers).json()["label_id"]
        # Simulate a field supplied by a trusted importer or reconciliation workflow.
        cur.execute("""INSERT INTO catalog.field(section_id,field_key,kind,amount,unit,basis_amount,basis_unit,status)
            SELECT section_id,'protein','nutrient',20,'g',100,'g',%s FROM catalog.section
            WHERE label_id=%s AND kind='nutrition'""",(status,label))
        for change in (dict(page=2),dict(nutrients=[dict(row,amount="21")]),dict(basis_kind="per_package")):
            assert client.post(path+"/labels",json={**draft,**change},headers=headers).status_code==422
        assert client.post(path+"/labels",json=draft,headers=headers).status_code==200
        fields=client.get(path).json()["versions"][0]["fields"]
        assert next(f["status"] for f in fields if f["key"]=="protein")==status
