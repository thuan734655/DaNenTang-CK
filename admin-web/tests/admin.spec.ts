import {test,expect,type Page} from '@playwright/test'
import {readFileSync} from 'node:fs'
const realm=JSON.parse(readFileSync('../infra/keycloak/realm-dev.json','utf8'))

async function loginAs(page:Page,name:string){
  await page.goto('/')
  await page.getByRole('button',{name:/Keycloak/}).click()
  await page.locator('#username').fill(name)
  await page.locator('#password').fill(realm.users.find(u=>u.username===name).credentials[0].value)
  await page.locator('#kc-login').click()
  await page.waitForURL('/')
}

for(const name of ['admin-dev','catalog-editor-001','auditor-001','account-operator-001','catalog-reviewer-001','clinical-reviewer-001','family-dev-001']){
  test(name,async({page},testInfo)=>{
    if(name==='catalog-editor-001')await page.setViewportSize({width:390,height:844})
    await loginAs(page,name)
    await expect(page.locator('h1')).toBeVisible()
    if(name==='family-dev-001'){
      await expect(page.getByRole('alert')).toContainText('không có quyền')
      for(const path of ['dashboard','audit']){
        expect((await page.request.get('/v1/admin/'+path)).status()).toBe(401)
      }
      await expect(page.locator('nav,.tiles,tbody')).toHaveCount(0)
      return
    }
    await expect(page.locator('h1')).toHaveText('Tổng quan')
    const audit=['admin-dev','auditor-001'].includes(name)
    const catalog=['admin-dev','catalog-editor-001','catalog-reviewer-001'].includes(name)
    await expect(page.getByRole('status')).toHaveCount(0)
    await expect(page.locator('.tiles')).toHaveCount(catalog?1:0)
    await expect(page.locator('nav a[href="#/audit"]')).toHaveCount(audit?1:0)
    const groups:Record<string,string[]>={
      'admin-dev':['catalog','dataset','rag','recent','release'],
      'auditor-001':['recent'],
      'clinical-reviewer-001':['dataset','rag'],
      'account-operator-001':[]
    }
    const dashboard=await page.request.get('/v1/admin/dashboard')
    expect(dashboard.status()).toBe(200)
    expect(Object.keys(await dashboard.json()).sort()).toEqual(groups[name]??['catalog'])
    if(name==='clinical-reviewer-001'){
      await expect(page.getByText('Dữ liệu và tri thức')).toBeVisible()
      await expect(page.getByText('Tác vụ RAG thất bại')).toBeVisible()
      await expect(page.getByText('Gói hiện hành')).toHaveCount(0)
    }
    if(name==='catalog-editor-001'){
      await expect(page.locator('nav a[href="#/users"], nav a[href="#/roles"]')).toHaveCount(0)
      expect((await page.request.get('/v1/admin/users')).status()).toBe(403)
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy()
    await page.screenshot({path:testInfo.outputPath('dashboard.png'),fullPage:true})
    await expect(page.locator('nav a[href="#/products"]')).toHaveCount(catalog?1:0)
    if(name==='catalog-reviewer-001'){
      await page.locator('nav a[href="#/products"]').click()
      await expect(page.getByText('Tạo SKU')).toHaveCount(0)
      await page.locator('tbody button').first().click()
      await expect(page.getByText('Lịch sử nhãn')).toBeVisible()
      await expect(page.getByText('Tạo bản sửa')).toHaveCount(0)
      await expect(page.getByText('Hủy bản nháp')).toHaveCount(0)
    }
    if(audit){
      await page.locator('nav a[href="#/audit"]').click()
      await page.getByLabel('Hành động').fill('auth.admin_login')
      await page.getByRole('button',{name:'Tìm kiếm'}).click()
      await expect(page.locator('tbody tr').first()).toContainText('Đăng nhập')
      await page.locator('tbody button').first().click()
      await expect(page.getByRole('dialog')).toContainText('login_ok')
      await page.keyboard.press('Escape')
    }else{
      expect((await page.request.get('/v1/admin/audit')).status()).toBe(403)
      await page.goto('/#/audit')
      await expect(page.getByRole('alert')).toContainText('không có quyền')
    }
    if(name==='catalog-reviewer-001'){
      await page.goto('/#/')
      await expect(page.locator('.tiles')).toBeVisible()
      await page.context().clearCookies()
      await page.getByRole('button',{name:'Làm mới'}).click()
      await expect(page.getByRole('alert')).toContainText('hết hạn')
      await expect(page.locator('.tiles')).toHaveCount(0)
      return
    }
    if(name==='catalog-editor-001')await page.getByLabel('Mở menu').click()
    await page.locator('.out').click()
    await expect(page.locator('h1')).toHaveText('Cổng quản trị')
  })
}

test('auditor can trace a denied editor request across independent sessions',async({page,browser,baseURL})=>{
  await loginAs(page,'catalog-editor-001')
  await expect(page.getByRole('heading',{name:'Tổng quan'})).toBeVisible()
  const denied=await page.request.get('/v1/admin/audit')
  expect(denied.status()).toBe(403)
  expect(await denied.json()).not.toHaveProperty('items')
  const id=denied.headers()['x-request-id']
  expect(id).toBeTruthy()
  const auditor=await browser.newPage({baseURL})
  try{
    await loginAs(auditor,'auditor-001')
    await expect(auditor.getByRole('heading',{name:'Tổng quan'})).toBeVisible()
    await auditor.locator('nav a[href="#/audit"]').click()
    await auditor.getByLabel('Hành động').fill('audit.read_events')
    await auditor.getByLabel('Kết quả').selectOption('denied')
    const filtered=auditor.waitForResponse(r=>r.url().includes('outcome=denied'))
    await auditor.getByRole('button',{name:'Tìm kiếm'}).click()
    const body=await (await filtered).json()
    const index=body.items.findIndex((row:{request_id:string})=>row.request_id===id)
    expect(index).toBeGreaterThanOrEqual(0)
    await expect(auditor.locator('tbody tr')).toHaveCount(body.items.length)
    await auditor.locator('tbody tr').nth(index).getByRole('button',{name:'Xem'}).click()
    const detail=auditor.getByRole('dialog')
    for(const value of [id,'audit.read_events','insufficient_role','Từ chối']){
      await expect(detail).toContainText(value)
    }
    await auditor.locator('dialog button').click()
    await auditor.locator('.out').click()
    await expect(auditor.getByRole('heading',{name:'Cổng quản trị'})).toBeVisible()
    expect((await auditor.request.get('/v1/admin/audit')).status()).toBe(401)
    expect((await page.request.get('/v1/admin/me')).status()).toBe(200)
  }finally{
    await auditor.close()
  }
})

test('auditor sees a filter error for a reversed date range and can reset it',async({page})=>{
  await loginAs(page,'auditor-001')
  await page.locator('nav a[href="#/audit"]').click()
  await expect(page.locator('tbody tr').first()).toBeVisible()
  const start=page.getByLabel('Từ thời điểm')
  const end=page.getByLabel('Đến trước')
  await start.fill('2026-02-02T00:00')
  await end.fill('2026-02-01T00:00')
  const pending=page.waitForResponse(r=>{
    const url=new URL(r.url())
    return url.pathname==='/v1/admin/audit'&&url.searchParams.has('start')
  })
  await page.getByRole('button',{name:'Tìm kiếm'}).click()
  expect((await pending).status()).toBe(422)
  await expect(page.getByRole('status')).toContainText(/bộ lọc|khoảng thời gian/i)
  await expect(page.locator('tbody')).toHaveCount(0)
  await page.getByRole('button',{name:'Xóa bộ lọc'}).click()
  await expect(start).toHaveValue('')
  await expect(end).toHaveValue('')
  await expect(page.getByRole('status')).toHaveCount(0)
  await expect(page.locator('tbody tr').first()).toBeVisible()
})

for(const name of ['admin-dev','account-operator-001']){
  test('ID-05 and CAT-03 routes in one session for '+name,async({page})=>{
    await loginAs(page,name)
    await expect(page.locator('h1')).toHaveText('Tổng quan')
    const admin=name==='admin-dev'
    await expect(page.locator('nav a[href="#/roles"]')).toHaveCount(admin?1:0)
    await expect(page.locator('nav a[href="#/audit"]')).toHaveCount(admin?1:0)
    const users=page.waitForResponse(r=>r.url().includes('/v1/admin/users?'))
    await page.locator('nav a[href="#/users"]').click()
    await expect(page.locator('h1')).toHaveText('Quản lý tài khoản và thiết bị')
    expect((await users).status()).toBe(200)
    if(admin){
      const staff=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/admin/users'&&new URL(r.url()).searchParams.get('account_type')==='staff')
      await page.locator('nav a[href="#/roles"]').click()
      await expect(page.locator('h1')).toHaveText('Phân quyền vai trò nhân viên')
      expect((await staff).status()).toBe(200)
      await page.locator('nav a[href="#/audit"]').click()
      await expect(page.getByLabel('Hành động')).toBeVisible()
      await expect(page.locator('tbody tr').first()).toBeVisible()
    }else{
      await page.goto('/#/roles')
      await expect(page.getByRole('alert')).toContainText('không có quyền')
      expect((await page.request.get('/v1/admin/audit')).status()).toBe(403)
    }
    await page.locator('nav a[href="#/"]').click()
    await expect(page.locator('h1')).toHaveText('Tổng quan')
    await expect(page.locator('.tiles')).toHaveCount(admin?1:0)
  })
}
