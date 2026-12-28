import {test,expect,type Page} from '@playwright/test'
import {CachedCatalogService} from '../../mobile/src/features/scan/cachedCatalogService'
import {HttpCatalogAdapter} from '../../mobile/src/features/scan/httpCatalogAdapter'
import {MemoryLookupCacheStore} from '../../mobile/src/storage/lookupCache'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

async function login(page:Page,username:string){
  await page.context().route('**/v1/admin/**',async route=>{
    const request=route.request()
    const endpoint=new URL(request.url())
    const response=await route.fetch({url:'http://127.0.0.1:8014'+endpoint.pathname+endpoint.search})
    await route.fulfill({response})
  })
  const realm=JSON.parse(readFileSync('../infra/keycloak/realm-dev.json','utf8'))
  const user=realm.users.find(u=>u.username===username)
  await page.goto('/')
  await page.getByRole('button',{name:/Keycloak/}).click()
  await page.locator('#username').fill(user.username)
  await page.locator('#password').fill(user.credentials[0].value)
  await page.locator('#kc-login').click()
  await page.getByRole('link',{name:'Sản phẩm'}).click()
}

test.beforeEach(async({page})=>{
  test.skip(!process.env.CAT04_ISOLATED,'Requires disposable database via backend.scripts.test_products_ui')
  await login(page,'catalog-editor-001')
})

test('CAT-04 / CAT-05 · edit, review, replace, withdraw and refresh',async({page,browser},info)=>{
  test.setTimeout(120000)
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  await expect(page.locator('tbody tr')).toHaveCount(7)
  await page.screenshot({path:info.outputPath('products.png'),fullPage:true})
  await page.locator('tbody button').first().click()
  await expect(page.getByText('Mở PDF nguồn')).toBeVisible()
  await button('Tạo bản sửa').click()
  await expect(page.locator('[name=page]')).toHaveValue('3')
  await expect(page.locator('.line select').nth(1)).toHaveValue('label_verified')
  await page.locator('[name=reason]').fill('Đối chiếu lại nhãn gốc')
  await button('Lưu nháp').click()
  await expect(button('v2 · Bản nháp')).toBeVisible()
  await button('Danh sách sản phẩm').click()
  await button('Tạo SKU').click()
  const sku='TEST-'+randomUUID().slice(0,8)
  const values={product_id:sku,gtin:'02000000000993',name:'Bánh hạt',brand:'Demo',variant:'Nguyên bản',pack:'100 g',source_url:'https://example.org/label.pdf',issuer:'Demo',page:'2',area:'Góc phải',reason:'Nhãn thử'}
  for(const [key,value] of Object.entries(values))await page.locator('[name='+key+']').fill(value)
  await page.locator('[name=sha256]').fill('a'.repeat(64))
  const basis=page.locator('[name=basis_amount]')
  await basis.fill('')
  await button('Lưu nháp').click()
  expect(await basis.evaluate((el:HTMLInputElement)=>el.validationMessage)).toContain('Vui lòng nhập')
  await basis.fill('100')
  await page.getByLabel('Giá trị (mg)').fill('0')
  await expect(page.locator('.line select').nth(1)).toHaveValue('unverified')
  await page.locator('.line select').nth(1).selectOption('label_verified')
  await button('Thêm chất').click()
  await button('Thêm dị nguyên').click()
  await page.getByLabel('Mã dị nguyên').fill('soy')
  await page.getByLabel('Nội dung nhãn').fill('Chứa đậu nành')
  await button('Lưu nháp').click()
  await expect(page.getByRole('alert')).toContainText('GTIN')
  await page.locator('[name=gtin]').fill('02000000000992')
  await expect(page.locator('.line select').nth(1)).toHaveValue('unverified')
  await page.locator('.line select').nth(1).selectOption('label_verified')
  await button('Lưu nháp').click()
  await expect(page.locator('h1')).toHaveText('Bánh hạt')
  await expect(page.locator('tbody')).toContainText('0 mg')
  await expect(page.locator('tbody')).toContainText('Đã đối chiếu nhãn')
  await expect(page.locator('tbody')).toContainText('Thiếu dữ liệu')
  await button('Tạo bản sửa').click()
  await page.locator('[name=name]').fill('Bánh hạt mới')
  const hash=page.locator('[name=sha256]')
  await expect(hash).toHaveValue('a'.repeat(64))
  await page.locator('[name=source_url]').fill('https://example.org/new.pdf')
  await expect(hash).toHaveValue('')
  await expect(page.locator('.line select').nth(1)).toHaveValue('unverified')
  await hash.fill('a'.repeat(64))
  await page.getByRole('checkbox').check()
  await page.locator('[name=reason]').fill('Sửa tên')
  await button('Lưu nháp').click()
  await expect(page.locator('h1')).toHaveText('Bánh hạt mới')
  await button('v1 · Bản nháp').click()
  await expect(page.locator('h1')).toHaveText('Bánh hạt')
  await button('v2 · Bản nháp').click()
  await button('Hủy bản nháp').click()
  await page.getByLabel('Lý do hủy').fill('Trùng phiên bản')
  await button('Xác nhận hủy').click()
  await expect(button('v2 · Đã hủy')).toBeVisible()
  await expect(page.locator('h1')).toHaveText('Bánh hạt')
  await button('v2 · Đã hủy').click()
  await expect(button('Tạo bản sửa')).toHaveCount(0)
  await button('Danh sách sản phẩm').click()
  await page.getByLabel('Tìm sản phẩm').fill(sku)
  await button('Tìm').click()
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText('Bản nháp')
  await button('Bánh hạt').click()
  await button('Tạo bản sửa').click()
  await expect(page.locator('h1')).toHaveText('Tạo bản sửa v3')
  await expect(page.locator('[name=source_url]')).toHaveValue(values.source_url)
  await expect(page.locator('.line select').nth(1)).toHaveValue('label_verified')
  await page.locator('[name=reason]').fill('Sửa từ bản đầu')
  await button('Lưu nháp').click()
  await expect(button('v3 · Bản nháp')).toBeVisible()
  await expect(button('v2 · Đã hủy')).toBeVisible()
  await expect(button('v1 · Bản nháp')).toBeVisible()
  await expect(button('Công bố nhãn')).toHaveCount(0)
  const review=await browser.newPage()
  await login(review,'catalog-reviewer-001')
  const click=(name:string)=>review.getByRole('button',{name,exact:true}).click()
  async function findProduct(){
    await review.getByLabel('Tìm sản phẩm').fill(sku)
    await click('Tìm')
    await review.locator('tbody button').filter({hasText:'Bánh hạt'}).click()
  }
  async function decide(action:string,status=200){
    await click(action)
    if(action==='Công bố nhãn'){
      await review.getByLabel(/Hạn xác minh/).fill('2099-01-01T08:00')
      await review.getByRole('checkbox').check()
    }
    await review.getByLabel('Lý do quyết định').fill('Đối chiếu PDF trang 3')
    const response=review.waitForResponse(r=>/\/(reviews|withdraw)$/.test(r.url()))
    await click('Xác nhận quyết định')
    const res=await response
    expect(res.status(),await res.text()).toBe(status)
    if(status===200){
      const d=await res.json()
      await expect(review.getByText('Request ID · '+d.request_id)).toBeVisible()
      console.log('CAT05',d.state,d.publication_id,d.request_id)
    }
  }
  const cacheStore=new MemoryLookupCacheStore()
  const upstream=new HttpCatalogAdapter({baseUrl:'http://127.0.0.1:8014'})
  const app=new CachedCatalogService({upstream,cacheStore,isOnline:()=>true})
  const code='02000000000992'
  async function check(revision:number|null){
    const scan=await app.lookupByGtin14(code)
    const detail=await upstream.getProductById(sku)
    const results=await upstream.searchByName('Bánh hạt')
    expect(scan.product?.revision??null,JSON.stringify(scan)).toBe(revision)
    expect(detail.product?.revision??null).toBe(revision)
    expect(results.filter(p=>p.id===sku).map(p=>p.revision)).toEqual(revision?[revision]:[])
    console.log('CAT05 scan/detail/search',revision,scan.status,'cache',(await cacheStore.list()).length)
  }
  await findProduct()
  await check(null)
  await review.locator('summary').filter({hasText:'Bằng chứng theo trường'}).click()
  await expect(review.locator('.review details a').first()).toBeVisible()
  await decide('Công bố nhãn')
  await check(3)
  await button('Tạo bản sửa').click()
  await page.locator('[name=name]').fill('Bánh hạt mới')
  await page.locator('[name=reason]').fill('Cập nhật tên')
  await button('Lưu nháp').click()
  await expect(button('v4 · Bản nháp')).toBeVisible()
  await check(3)
  await click('Danh sách sản phẩm')
  await findProduct()
  await decide('Công bố nhãn')
  await check(4)
  expect(await cacheStore.list()).toHaveLength(1)
  const race=await review.evaluate(async sku=>{
    const root='/v1/admin/'
    const csrf=(await fetch(root+'me')).headers.get('X-CSRF-Token')!
    const h=await (await fetch(root+'products/'+sku)).json()
    const v=h.versions[0]
    return Promise.all([1,2].map(async i=>(await fetch(root+'labels/'+v.label_id+'/reviews',{
      method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,'X-Request-Id':crypto.randomUUID()},
      body:JSON.stringify({reason:'Check '+i,expected_revision:v.revision,expected_publication_id:h.publication_id,
        verdict:'needs_verification',fingerprint:v.fingerprint})
    })).status))
  },sku)
  expect(race.sort()).toEqual([200,409])
  await decide('Thu hồi sản phẩm',409)
  await expect(review.getByText(/Dữ liệu đã thay đổi/)).toBeVisible()
  expect((await app.lookupByGtin14(code)).status).toBe('needs_verification')
  await decide('Công bố nhãn')
  // A failed refresh must leave the reviewer unable to submit stale decisions.
  await review.route('**/v1/admin/products/'+sku,route=>route.fulfill({status:503}),{times:1})
  await review.route('**/v1/admin/products/'+sku+'/withdraw',
    route=>route.fulfill({status:409,json:{detail:'stale'}}),{times:1})
  await decide('Thu hồi sản phẩm',409)
  await expect(review.getByRole('alert')).toBeVisible()
  await expect(review.getByText(/Đã tải lại lịch sử/)).toHaveCount(0)
  await expect(review.getByRole('button',{name:'Thu hồi sản phẩm'})).toHaveCount(0)
  await click('Tải lại')
  await decide('Yêu cầu xác minh lại')
  expect((await app.lookupByGtin14(code)).status).toBe('needs_verification')
  await decide('Thu hồi sản phẩm')
  await check(null)
  expect(await cacheStore.list()).toHaveLength(0)
  await expect(review.getByText('v3 · Đã thay thế')).toBeVisible()
  await expect(review.getByText('v4 · Đã thu hồi')).toBeVisible()
  await expect(review.getByText(/Request ID ·/)).toHaveCount(5)
  await review.close()
})

async function fillSku(page:Page){
  const sku='QA-'+randomUUID().slice(0,8)
  await page.getByRole('button',{name:'Tạo SKU'}).click()
  const fields={product_id:sku,gtin:'96385074',name:'Sữa gạo thử',brand:'Demo',variant:'Hạt dẻ',
    pack:'200 mL',source_url:'https://example.org/demo.pdf',issuer:'Nhãn thử',page:'11',
    area:'Góc trên bên trái',reason:'Kiểm thử CAT-04'}
  for(const [key,value] of Object.entries(fields))await page.locator('[name='+key+']').fill(value)
  return sku
}

test('CAT-04 · validate basis, duplicate rows and decimal-comma servings before saving',async({page})=>{
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const writes:unknown[]=[]
  page.on('request',r=>{
    if(r.method()==='POST'&&new URL(r.url()).pathname==='/v1/admin/products')writes.push(r.postDataJSON())
  })
  await fillSku(page)
  await page.locator('[name=basis_kind]').selectOption('per_100_ml')
  await button('Lưu nháp').click()
  await expect(page.getByRole('alert')).toContainText('Đơn vị phải khớp cơ sở')
  await page.locator('[name=basis_unit]').selectOption('mL')
  await page.locator('[name=basis_amount]').fill('25,5')
  await button('Lưu nháp').click()
  await expect(page.getByRole('alert')).toContainText('Lượng phải khớp cơ sở')
  await page.locator('[name=basis_kind]').selectOption('per_serving')
  await page.locator('[name=display]').fill('Một phần')
  await page.getByLabel('Giá trị (mg)').fill('0,125')
  await button('Thêm chất').click()
  await page.getByLabel('Chất dinh dưỡng').nth(1).selectOption('sodium')
  await button('Lưu nháp').click()
  await expect(page.getByRole('alert')).toContainText('Không nhập trùng')
  await button('Xóa chất 2').click()
  await expect(button('Xóa chất 1')).toBeDisabled()
  await page.locator('textarea[name=ingredients]').fill('Gạo\n  Nước  \n\nĐậu nành')
  await button('Thêm dị nguyên').click()
  await page.getByLabel('Mã dị nguyên').fill('milk')
  await page.getByLabel('Khai báo').selectOption('may_contain')
  await page.getByLabel('Nội dung nhãn').fill('Có thể chứa sữa')
  expect(writes).toHaveLength(0)
  await button('Lưu nháp').click()
  await expect(page.getByRole('heading',{name:'Sữa gạo thử'})).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    basis_kind:'per_serving',basis_unit:'mL',basis_amount:'25.5',display:'Một phần',
    nutrients:[{key:'sodium',unit:'mg',amount:'0.125',status:'unverified'}],
    ingredients:['Gạo','Nước','Đậu nành'],
    allergens:[{key:'milk',observation:'may_contain',text:'Có thể chứa sữa'}]
  })
  await expect(page.locator('tbody')).toContainText('0.125 mg')
  await expect(page.locator('tbody')).toContainText('pdf_page=11')
  await expect(page.getByText('Gạo, Nước, Đậu nành')).toBeVisible()
  await expect(page.getByRole('link',{name:'Mở PDF nguồn'})).toHaveAttribute('href','https://example.org/demo.pdf#page=11')
  await button('Tạo bản sửa').click()
  await expect(page.getByLabel('Khai báo')).toHaveValue('may_contain')
  await expect(page.locator('[name=basis_amount]')).toHaveValue('25.5')
})

test('CAT-04 · retry after a lost creation response, then discard the only version',async({page})=>{
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const sku=await fillSku(page)
  const ids:string[]=[]
  const labels:number[]=[]
  // The first write really commits. Only its HTTP response is replaced.
  await page.route('**/v1/admin/products',async route=>{
    const r=route.request()
    if(r.method()!=='POST')return route.fallback()
    ids.push(r.headers()['x-request-id'])
    const saved=await route.fetch({url:'http://127.0.0.1:8014/v1/admin/products'})
    expect(saved.status()).toBe(201)
    labels.push((await saved.json()).label_id)
    if(ids.length===1)return route.fulfill({status:503})
    await route.fulfill({response:saved})
  })
  await button('Lưu nháp').click()
  await expect(page.getByRole('alert')).toContainText('Vui lòng thử lại')
  await expect(page.locator('[name=product_id]')).toHaveValue(sku)
  await button('Lưu nháp').click()
  await expect(button('v1 · Bản nháp')).toBeVisible()
  expect(ids[0]).toBeTruthy()
  expect(ids).toEqual([ids[0],ids[0]])
  expect(labels).toEqual([labels[0],labels[0]])
  await expect(page.locator('.versions button')).toHaveCount(1)
  await button('Hủy bản nháp').click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await button('Hủy bản nháp').click()
  await page.getByLabel('Lý do hủy').fill('  ')
  await button('Xác nhận hủy').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByLabel('Lý do hủy').fill('Sai vùng trích dẫn')
  await button('Xác nhận hủy').click()
  await expect(button('v1 · Đã hủy')).toBeVisible()
  await expect(page.getByText('Sai vùng trích dẫn')).toBeVisible()
  await expect(button('Tạo bản sửa')).toHaveCount(0)
  await expect(button('Hủy bản nháp')).toHaveCount(0)
  await button('Danh sách sản phẩm').click()
  await page.getByLabel('Tìm sản phẩm').fill(sku)
  await page.getByLabel('Nhãn mới nhất').selectOption('draft')
  await button('Tìm').click()
  await expect(page.getByText('Không tìm thấy sản phẩm.')).toBeVisible()
  await page.getByLabel('Nhãn mới nhất').selectOption('discarded')
  await button('Tìm').click()
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText(sku)
  await expect(page.locator('tbody')).toContainText('Đã hủy')
})

test('CAT-04 · stale tab cannot overwrite a newer version of the same label',async({page,context})=>{
  const other=await context.newPage()
  await other.goto('/#/products')
  for(const tab of [page,other]){
    await tab.getByLabel('Tìm sản phẩm').fill('8934614015025')
    await tab.getByRole('button',{name:'Tìm',exact:true}).click()
    await expect(tab.locator('tbody tr')).toHaveCount(1)
    await tab.locator('tbody button').click()
    await expect(tab.getByRole('link',{name:'Mở PDF nguồn'})).toHaveAttribute('href',/#page=27$/)
    await tab.getByRole('button',{name:'Tạo bản sửa'}).click()
    await tab.locator('[name=reason]').fill('Kiểm tra phiên bản')
  }
  await page.locator('[name=name]').fill('Bản được lưu trước')
  await page.getByRole('button',{name:'Lưu nháp'}).click()
  await expect(page.getByRole('heading',{name:'Bản được lưu trước'})).toBeVisible()
  await other.locator('[name=name]').fill('Bản chưa lưu')
  const conflict=other.waitForResponse(r=>r.url().endsWith('/labels')&&r.request().method()==='POST')
  await other.getByRole('button',{name:'Lưu nháp'}).click()
  expect((await conflict).status()).toBe(409)
  await expect(other.getByRole('alert')).toContainText('Nhãn đã thay đổi')
  await expect(other.locator('[name=name]')).toHaveValue('Bản chưa lưu')
  await other.reload()
  await other.getByRole('button',{name:'Bản được lưu trước'}).click()
  await expect(other.locator('.versions button')).toHaveCount(2)
  await expect(other.locator('h1')).toHaveText('Bản được lưu trước')
  await other.close()
})

test('CAT-04 · reload list after 503 without dropping the current filter',async({page})=>{
  const search=page.getByLabel('Tìm sản phẩm')
  await expect(page.locator('tbody tr').first()).toBeVisible()
  await page.route('**/v1/admin/products?**',r=>r.fulfill({
    status:503,json:{detail:'internal-test-detail'}
  }),{times:1})
  await search.fill('8934614015025')
  await page.getByRole('button',{name:'Tìm',exact:true}).click()
  await expect(page.getByRole('alert')).toContainText('Vui lòng thử lại')
  await expect(page.locator('body')).not.toContainText('internal-test-detail')
  await expect(page.locator('tbody')).toHaveCount(0)
  await page.getByRole('button',{name:'Tải lại'}).click()
  await expect(search).toHaveValue('8934614015025')
  await expect(page.locator('tbody tr')).toHaveCount(1)
  await expect(page.locator('tbody')).toContainText('8934614015025')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('CAT-04 · cursor, detail and return preserve filters across pages',async({page})=>{
  const prefix='PAGE-'+randomUUID().slice(0,8)
  const ids=Array.from({length:11},(_,i)=>prefix+'-'+String(i).padStart(2,'0'))
  // Requests use the same disposable API and authenticated browser session as the form.
  const statuses=await page.evaluate(async ids=>{
    const me=await fetch('/v1/admin/me')
    const csrf=me.headers.get('X-CSRF-Token')!
    const statuses=[]
    for(const id of ids){
      const response=await fetch('/v1/admin/products',{
        method:'POST',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,'X-Request-Id':crypto.randomUUID()},
        body:JSON.stringify({
          product_id:id,market:'VN',expected_revision:0,reason:'Thử phân trang',gtin:'96385074',
          name:'Bánh '+id,brand:'Demo',variant:'Gạo',pack:'20 g',
          basis_amount:'100',basis_kind:'per_100_g',basis_unit:'g',
          source_url:'https://example.org/demo.pdf',issuer:'Demo',page:2,area:'Bảng 1',
          nutrients:[{key:'sodium',unit:'mg',amount:'0',status:'unverified'}],
          allergens:[],ingredients:['Gạo']
        })
      })
      statuses.push(response.status)
    }
    return statuses
  },ids)
  expect(statuses).toEqual(ids.map(()=>201))
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const rows=page.locator('tbody tr td:first-child small')
  await page.getByLabel('Tìm sản phẩm').fill(prefix)
  await page.getByLabel('Thị trường').fill('VN')
  await page.getByLabel('Nhãn mới nhất').selectOption('draft')
  await button('Tìm').click()
  await expect(rows).toHaveText(ids.slice(0,10))
  await expect(button('Trước')).toBeDisabled()
  await button('Sau').click()
  await expect(rows).toHaveText([ids[10]])
  await expect(button('Sau')).toBeDisabled()
  await button('Bánh '+ids[10]).click()
  await expect(page.locator('h1')).toHaveText('Bánh '+ids[10])
  await button('Danh sách sản phẩm').click()
  await expect(rows).toHaveText([ids[10]])
  await expect(page.getByLabel('Tìm sản phẩm')).toHaveValue(prefix)
  await expect(page.getByLabel('Thị trường')).toHaveValue('VN')
  await expect(page.getByLabel('Nhãn mới nhất')).toHaveValue('draft')
  await button('Trước').click()
  await expect(rows).toHaveText(ids.slice(0,10))
  await page.getByLabel('Nhãn mới nhất').selectOption('discarded')
  await button('Tìm').click()
  await expect(page.getByText('Không tìm thấy sản phẩm.')).toBeVisible()
  await button('Đặt lại').click()
  await expect(page.getByLabel('Tìm sản phẩm')).toHaveValue('')
  await expect(page.getByLabel('Thị trường')).toHaveValue('')
  await expect(page.getByLabel('Nhãn mới nhất')).toHaveValue('')
  await expect(button('Trước')).toBeDisabled()
})

test('CAT-04 · expired session removes unsaved fields and prevents saving',async({page,context})=>{
  const sku=await fillSku(page)
  await context.clearCookies()
  const pending=page.waitForResponse(r=>r.url().endsWith('/v1/admin/products')&&r.request().method()==='POST')
  await page.getByRole('button',{name:'Lưu nháp'}).click()
  expect((await pending).status()).toBe(401)
  await expect(page.getByRole('alert')).toContainText('hết hạn')
  await expect(page.locator('form.editor, nav')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(sku)
  await expect(page.getByRole('button',{name:/Keycloak/})).toBeVisible()
})

test('CAT-04 · failed detail reload after a committed save must be visible',async({page})=>{
  const sku=await fillSku(page)
  const path='/v1/admin/products/'+sku
  // Only fail the first read. The write is real and the next read verifies persistence.
  await page.route('**'+path,r=>r.fulfill({status:503}),{times:1})
  const write=page.waitForResponse(r=>r.url().endsWith('/v1/admin/products')&&r.request().method()==='POST')
  const read=page.waitForResponse(r=>r.url().endsWith(path)&&r.request().method()==='GET')
  await page.getByRole('button',{name:'Lưu nháp'}).click()
  expect((await write).status()).toBe(201)
  expect((await read).status()).toBe(503)
  const revisions=await page.evaluate(async path=>{
    const response=await fetch(path)
    return (await response.json()).versions.map((v:{revision:number})=>v.revision)
  },path)
  expect(revisions).toEqual([1])
  await expect(page.locator('[role="alert"], [role="status"]').first()).toContainText(
    /đã lưu|thử lại|tải lại|không thể tải/i,{timeout:4000})
  const repeatedWrites:string[]=[]
  page.on('request',r=>{if(r.method()==='POST')repeatedWrites.push(r.url())})
  await page.getByRole('button',{name:'Tải lại'}).click()
  await expect(page.locator('h1')).toHaveText('Sữa gạo thử')
  await expect(page.locator('.versions button')).toHaveCount(1)
  expect(repeatedWrites).toEqual([])
})
