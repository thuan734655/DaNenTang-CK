import { test, expect } from '@playwright/test'

const citation = { source_id: 1, title: 'Nguồn kiểm thử', uri: 'https://example.org/evidence', locator: 'Bảng 2, dòng 7', external_id: 'source-1', version: '1', issuer: 'Test', checked_on: '2026-12-17' }
const base = { item_id: 1, kind: 'study', external_id: 'study-1', version: '1', status: 'pending', topic: 'purine', language: 'vi', channel: 'real', digest: 'abc', batch_id: 1,
  body: { citation: 'Nghiên cứu kiểm thử', year: 2020 }, citations: [citation], related_items: [], reviews: [], previous_version: null, diff: [], affected_releases: [] }

test('study exposes food measurements and evidence without inventing recommendations', async ({ page }) => {
  await page.route('**/v1/admin/me', route => route.fulfill({ json: { actor_id: 'test', username: 'reviewer', roles: ['system_admin'], session_expires_at: new Date(Date.now() + 3600000).toISOString() } }))
  await page.route('**/v1/admin/knowledge/items/1', route => route.fulfill({ json: { ...base, related_items: [{
    item_id: 2, kind: 'purine', external_id: 'food-2', version: '2', status: 'pending', relation: 'cites_study',
    body: { description_en: 'Food sample, raw', basis_unit: 'mg/100g', measurements: { total_four_purine_bases: { status: 'reported', value: '162' } } }, citations: [citation],
  }] } }))
  await page.goto('/#/knowledge/1')
  await expect(page.getByRole('heading', { name: 'Đối chiếu bệnh lý, thực phẩm và bằng chứng' })).toBeVisible()
  await page.locator('.kb-foods summary').click()
  await expect(page.locator('.kb-foods')).toContainText('162')
  await expect(page.locator('.kb-foods')).toContainText('mg/100g')
  await expect(page.locator('.kb-foods')).toContainText('Bảng 2, dòng 7')
  await expect(page.locator('.kb-foods')).toContainText('Kết luận nên ăn hay cần tránh cần quy tắc bệnh lý')
  await expect(page.locator('.kb-foods')).toContainText('Chờ duyệt')
  await page.getByRole('searchbox', { name: 'Tìm thực phẩm đối chiếu' }).fill('no-match')
  await expect(page.getByText('Không có thực phẩm khớp tìm kiếm.')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('rule shows declared scope and conditions; missing food links stay explicit', async ({ page }) => {
  await page.route('**/v1/admin/me', route => route.fulfill({ json: { actor_id: 'test', username: 'reviewer', roles: ['clinical_reviewer'], session_expires_at: new Date(Date.now() + 3600000).toISOString() } }))
  await page.route('**/v1/admin/knowledge/items/1', route => route.fulfill({ json: { ...base, kind: 'rule', body: {
    condition_ids: ['condition-fixture'], population: 'Đối tượng thử nghiệm', required_inputs: ['verified_input'], operator: '>', threshold: 0, unit: 'g', behavior_vi: 'Khuyến nghị thử nghiệm có điều kiện',
  } } }))
  await page.goto('/#/knowledge/1')
  const panel = page.getByRole('region', { name: 'Đối chiếu trước khi duyệt' })
  await expect(panel).toContainText('condition-fixture')
  await expect(panel).toContainText('Đối tượng thử nghiệm')
  await expect(panel).toContainText('verified_input')
  await expect(panel).toContainText('Khuyến nghị thử nghiệm có điều kiện')
  await expect(panel).toContainText('Chưa có bản ghi thực phẩm liên kết')
  await expect(page.getByRole('button', { name: 'Phê duyệt', exact: true })).toBeDisabled()
})

test('older API summaries retain food count and load evidence on expansion', async ({ page }) => {
  await page.route('**/v1/admin/me', route => route.fulfill({ json: { actor_id: 'test', username: 'reviewer', roles: ['system_admin'], session_expires_at: new Date(Date.now() + 3600000).toISOString() } }))
  await page.route('**/v1/admin/knowledge/items/1', route => route.fulfill({ json: { ...base, related_items: [
    { item_id: 2, kind: 'purine', external_id: 'food-2', version: '1', description: 'Chicken sample', relation: 'cites_study' },
  ] } }))
  await page.route('**/v1/admin/knowledge/items/2', route => route.fulfill({ json: { ...base, item_id: 2, kind: 'purine', body: { description_en: 'Chicken sample', basis_unit: 'mg/100g', value: '174.9' } } }))
  await page.goto('/#/knowledge/1')
  await expect(page.getByRole('heading', { name: 'Thực phẩm và số liệu liên quan (1)' })).toBeVisible()
  await page.locator('.kb-foods summary').click()
  await expect(page.locator('.kb-foods')).toContainText('174.9')
  await expect(page.locator('.kb-foods')).toContainText('Bảng 2, dòng 7')
})
