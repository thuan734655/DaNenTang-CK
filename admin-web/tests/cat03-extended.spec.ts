import {expect, test, type Page} from '@playwright/test'

// Controlled responses complement real Keycloak sessions in admin.spec.ts.
async function session(page:Page, roles:string[]){
  await page.route('**/v1/admin/me', route=>route.fulfill({
    headers:{'X-CSRF-Token':'test-token'},
    json:{actor_id:'staff',username:'staff',roles,reauthenticated_at:null,
          session_expires_at:new Date(Date.now()+3600000).toISOString()}
  }))
}

const catalog={catalog:{total:7,published:3,draft:2,verification:1,withdrawn:1}}
const event={request_id:'00000000-0000-4000-8000-000000000001',actor_subject:'staff-test',
  actor_issuer:'dev',action:'auth.admin_login',resource_type:'user',resource_id:'test',
  outcome:'succeeded',reason_code:'login_ok',occurred_at:'2026-01-01T00:00:00Z'}

test('dashboard shows loading, recovers from 503 and hides unauthorized groups',async({page})=>{
  await session(page,['catalog_editor'])
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  let retry=false
  await page.route('**/v1/admin/dashboard',async route=>{
    await gate
    if(!retry)return route.fulfill({status:503,body:'server-internal-data'})
    await route.fulfill({json:catalog})
  })
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('Đang tải dữ liệu')
  release()
  await expect(page.getByRole('status')).toContainText('Không thể tải dữ liệu')
  await expect(page.locator('body')).not.toContainText('server-internal-data')
  retry=true
  await page.getByRole('button',{name:'Thử lại'}).click()
  await expect(page.locator('.ring strong')).toHaveText('7')
  await expect(page.locator('.legend b')).toHaveText(['3','2','1','1'])
  await expect(page.getByText('Dữ liệu và tri thức')).toHaveCount(0)
  await expect(page.getByText('Hoạt động gần đây')).toHaveCount(0)
})

test('empty dashboard and keyboard skip link',async({page})=>{
  await session(page,['account_operator'])
  await page.route('**/v1/admin/dashboard',route=>route.fulfill({json:{}}))
  await page.goto('/')
  await expect(page.getByText('Chưa có số liệu cho vai trò của bạn.')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.locator('.skip')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()
})

test('direct audit link denied before fetching any records',async({page})=>{
  await session(page,['catalog_editor'])
  const calls:string[]=[]
  await page.route('**/v1/admin/audit**',route=>{
    calls.push(route.request().url())
    return route.fulfill({json:{items:[event],has_more:false}})
  })
  await page.goto('/#/audit')
  await expect(page.getByRole('alert')).toContainText('không có quyền')
  await expect(page.locator('nav a[href="#/audit"]')).toHaveCount(0)
  expect(calls).toEqual([])
})

test('mobile navigation opens and closes with Escape',async({page})=>{
  await session(page,['auditor'])
  await page.setViewportSize({width:375,height:740})
  await page.route('**/v1/admin/dashboard',route=>route.fulfill({json:{recent:[]}}))
  await page.goto('/')
  const menu=page.getByRole('button',{name:'Mở menu'})
  await menu.click()
  await expect(menu).toHaveAttribute('aria-expanded','true')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveAttribute('aria-expanded','false')
})

test('audit pagination, keyboard detail, filters and empty results',async({page})=>{
  await session(page,['auditor'])
  await page.route('**/v1/admin/audit**',route=>{
    const q=new URL(route.request().url()).searchParams
    const actor=q.get('actor')
    return route.fulfill({json:{items:actor?[]:[{...event,actor_subject:'staff-'+q.get('page')}],
      has_more:!actor&&q.get('page')==='1'}})
  })
  await page.goto('/#/audit')
  const back=page.getByRole('button',{name:'Trước',exact:true})
  const next=page.getByRole('button',{name:'Sau',exact:true})
  await expect(back).toBeDisabled()
  await next.click()
  await expect(page.locator('tbody')).toContainText('staff-2')
  await expect(next).toBeDisabled()
  await page.getByRole('button',{name:'Xem',exact:true}).press('Enter')
  await expect(page.getByRole('dialog')).toContainText(event.request_id)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByLabel('Người thực hiện').fill('  absent  ')
  await page.getByLabel('Hành động').fill('auth.admin_login')
  await page.getByLabel('Đối tượng').fill('user/test')
  await page.getByLabel('Kết quả').selectOption('denied')
  const request=page.waitForRequest(r=>r.url().includes('actor=absent'))
  await page.getByRole('button',{name:'Tìm kiếm'}).click()
  expect(Object.fromEntries(new URL((await request).url()).searchParams)).toMatchObject({
    page:'1',limit:'10',actor:'absent',action:'auth.admin_login',resource:'user/test',outcome:'denied'
  })
  await expect(page.getByText('Không có sự kiện phù hợp.')).toBeVisible()
  await expect(page.locator('tbody')).toHaveCount(0)
  await page.getByRole('button',{name:'Xóa bộ lọc'}).click()
  await expect(page.locator('tbody')).toContainText('staff-1')
  await expect(page.getByLabel('Người thực hiện')).toHaveValue('')
})

for(const status of [401,403,422]){
  test('audit handles HTTP '+status+' without retaining previous rows',async({page})=>{
    await session(page,['auditor'])
    await page.route('**/v1/admin/audit**',route=>route.request().url().includes('action=')
      ?route.fulfill({status,body:'private-detail'})
      :route.fulfill({json:{items:[event],has_more:false}}))
    await page.goto('/#/audit')
    await expect(page.locator('tbody')).toContainText('staff-test')
    await page.getByLabel('Hành động').fill('test')
    await page.getByRole('button',{name:'Tìm kiếm'}).click()
    if(status===401){
      await expect(page.getByRole('alert')).toContainText('hết hạn')
      await expect(page.getByRole('navigation')).toHaveCount(0)
    }else{
      await expect(page.getByRole('status')).toContainText(status===403?'không có quyền':'Kiểm tra lại bộ lọc')
    }
    await expect(page.locator('tbody')).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText('private-detail')
  })
}

test.describe('Vietnamese local audit time',()=>{
  test.use({timezoneId:'Asia/Ho_Chi_Minh'})

  test('submitting local midnight sends UTC and reset clears both ends',async({page})=>{
    await session(page,['auditor'])
    await page.route('**/v1/admin/audit**',route=>route.fulfill({json:{items:[],has_more:false}}))
    await page.goto('/#/audit')
    await expect(page.getByText('Không có sự kiện phù hợp.')).toBeVisible()
    const start=page.getByLabel('Từ thời điểm')
    const end=page.getByLabel('Đến trước')
    await start.fill('2026-01-01T00:00')
    await end.fill('2026-01-01T01:00')
    async function submit(name:string){
      const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/admin/audit')
      await page.getByRole('button',{name}).click()
      return new URL((await response).url()).searchParams
    }
    const query=await submit('Tìm kiếm')
    expect(query.get('start')).toBe('2025-12-31T17:00:00.000Z')
    expect(query.get('end')).toBe('2025-12-31T18:00:00.000Z')
    const cleared=await submit('Xóa bộ lọc')
    expect(cleared.has('start')||cleared.has('end')).toBe(false)
    await expect(start).toHaveValue('')
    await expect(end).toHaveValue('')
  })
})

test('a mismatched callback state clears the URL and does not exchange the code',async({page})=>{
  await page.addInitScript(()=>sessionStorage.setItem('oidc-state','expected'))
  const calls:string[]=[]
  await page.route('**/v1/admin/**',route=>{
    calls.push(route.request().url())
    return route.fulfill({status:401})
  })
  await page.goto('/auth/callback?code=test-code&state=wrong')
  await expect(page.getByRole('alert')).toContainText('Đăng nhập bị hủy')
  await expect(page).toHaveURL('/')
  expect(await page.evaluate(()=>sessionStorage.getItem('oidc-state'))).toBeNull()
  expect(calls).toEqual([])
})

test('logout sends the session CSRF token and a failed logout is retryable',async({page})=>{
  await session(page,['account_operator'])
  await page.route('**/v1/admin/dashboard',route=>route.fulfill({json:{}}))
  const requests:{method:string,token:string,body:unknown}[]=[]
  await page.route('**/v1/admin/auth/logout',route=>{
    const r=route.request()
    requests.push({method:r.method(),token:r.headers()['x-csrf-token'],body:r.postDataJSON()})
    return route.fulfill({status:requests.length===1?503:204})
  })
  await page.goto('/')
  const logout=page.getByRole('button',{name:'Đăng xuất'})
  await logout.click()
  await expect(page.getByRole('alert')).toContainText('Vui lòng thử lại')
  await logout.click()
  await expect(page.getByRole('alert')).toContainText('đã đăng xuất')
  await expect(page.getByRole('navigation')).toHaveCount(0)
  const expected={method:'POST',token:'test-token',body:{}}
  expect(requests).toEqual([expected,expected])
})

test('knowledge dashboard refreshes release and RAG counts for combined roles',async({page})=>{
  await session(page,['clinical_reviewer','release_publisher'])
  let version:number|null=null
  await page.route('**/v1/admin/dashboard',route=>route.fulfill({json:{
    dataset:{pending_review:2,pending_import:3,invalid:4,imported:1},
    rag:{failed:version===null?5:0,review:1},release:{current_version:version}
  }}))
  await page.goto('/')
  const values=page.locator('.panels p b')
  await expect(values).toHaveText(['2','3','4','5','Chưa phát hành'])
  version=7
  await page.getByRole('button',{name:'Làm mới'}).click()
  await expect(values).toHaveText(['2','3','4','0','v7'])
  await expect(page.locator('.tiles, nav a[href="#/audit"]')).toHaveCount(0)
  await expect(page.getByText('Hoạt động gần đây')).toHaveCount(0)
})

test('session timer removes an open audit dialog without waiting for another API call',async({page})=>{
  const now=new Date('2026-01-01T00:00:00Z')
  await page.clock.install({time:now})
  await page.clock.pauseAt(new Date(now.getTime()+1000))
  await page.route('**/v1/admin/me',route=>route.fulfill({json:{
    actor_id:'staff',username:'staff',roles:['auditor'],reauthenticated_at:null,
    session_expires_at:'2026-01-01T00:01:00Z'
  }}))
  await page.route('**/v1/admin/audit**',route=>route.fulfill({json:{items:[event],has_more:false}}))
  await page.goto('/#/audit')
  await page.getByRole('button',{name:'Xem',exact:true}).click()
  await expect(page.getByRole('dialog')).toContainText(event.request_id)
  await page.clock.fastForward(59000)
  await expect(page.getByRole('alert')).toContainText('hết hạn')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(event.actor_subject)
})

test('mobile auditor can follow recent activity and return without retaining a detail',async({page})=>{
  await page.setViewportSize({width:390,height:844})
  await session(page,['auditor'])
  const extra={...event,email:'private@example.invalid',profile:'sensitive-data'}
  await page.route('**/v1/admin/dashboard',r=>r.fulfill({json:{recent:[extra]}}))
  await page.route('**/v1/admin/audit**',r=>r.fulfill({json:{items:[extra],has_more:false}}))
  await page.goto('/')
  await page.getByRole('link',{name:'Xem tất cả'}).click()
  await expect(page.locator('nav [aria-current="page"]')).toHaveAttribute('href','#/audit')
  await expect(page.getByRole('heading',{name:'Nhật ký quản trị'})).toBeVisible()
  const show=page.getByRole('button',{name:'Xem',exact:true})
  await show.press('Enter')
  await expect(page.getByRole('dialog')).toContainText(event.request_id)
  await expect(page.locator('body')).not.toContainText(extra.email)
  await expect(page.locator('body')).not.toContainText(extra.profile)
  await page.keyboard.press('Escape')
  await expect(show).toBeFocused()
  await page.goBack()
  await expect(page.getByRole('heading',{name:'Hoạt động gần đây'})).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy()
})

test('a new audit search cancels a slower request and keeps the latest result',async({page})=>{
  await session(page,['auditor'])
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  await page.route('**/v1/admin/audit**',async route=>{
    const actor=new URL(route.request().url()).searchParams.get('actor')||'initial'
    if(actor==='slow')await gate
    await route.fulfill({json:{items:[{...event,actor_subject:actor}],has_more:false}})
  })
  await page.goto('/#/audit')
  await expect(page.locator('tbody')).toContainText('initial')
  const actor=page.getByLabel('Người thực hiện')
  const search=page.getByRole('button',{name:'Tìm kiếm'})
  const pending=page.waitForRequest(r=>r.url().includes('actor=slow'))
  await actor.fill('slow')
  await search.click()
  const slow=await pending
  const cancelled=page.waitForEvent('requestfailed',r=>r===slow)
  try{
    await expect(page.locator('tbody')).toHaveCount(0)
    await actor.fill('newest')
    await search.click()
    await expect(page.locator('tbody')).toContainText('newest')
  }finally{
    release()
  }
  await cancelled
  await expect(page.locator('tbody')).toContainText('newest')
  await expect(page.locator('tbody')).not.toContainText('slow')
})

test('a valid callback consumes state once and cannot be replayed',async({page})=>{
  await session(page,['catalog_editor'])
  await page.route('**/v1/admin/dashboard',r=>r.fulfill({json:catalog}))
  const exchanges:unknown[]=[]
  await page.route('**/v1/admin/auth/callback',route=>{
    exchanges.push(route.request().postDataJSON())
    return route.fulfill({json:{}})
  })
  await page.goto('/')
  await page.evaluate(()=>sessionStorage.setItem('oidc-state','once'))
  const callback='/auth/callback?code=single-use&state=once'
  await page.goto(callback)
  await expect(page.locator('.ring strong')).toHaveText('7')
  await expect(page).toHaveURL('/')
  expect(await page.evaluate(()=>sessionStorage.getItem('oidc-state'))).toBeNull()
  await page.goto(callback)
  await expect(page.getByRole('alert')).toContainText('Đăng nhập bị hủy')
  await expect(page).toHaveURL('/')
  await expect(page.locator('.tiles')).toHaveCount(0)
  expect(exchanges).toEqual([{code:'single-use',state:'once'}])
})
