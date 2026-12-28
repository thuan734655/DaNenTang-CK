import { useId, useState } from 'react'
import './measurements.css'

const labels: Record<string, string> = {
  year: 'Năm công bố', method: 'Phương pháp nghiên cứu', country: 'Quốc gia', citation: 'Trích dẫn khoa học',
  id: 'Mã định danh', kind: 'Loại', topic: 'Chủ đề', text: 'Nội dung', language: 'Ngôn ngữ', version: 'Phiên bản',
  status: 'Trạng thái', source_id: 'Mã nguồn', source_ids: 'Các mã nguồn', locator: 'Vị trí trong nguồn',
  citations: 'Nguồn trích dẫn', source_codes: 'Mã tham chiếu', source_years: 'Năm của nguồn',
  population: 'Đối tượng nghiên cứu', evidence_grade: 'Mức độ bằng chứng', evidence_ids: 'Mã bằng chứng',
  statement_vi: 'Nhận định', usage: 'Mục đích sử dụng', data_use: 'Cách sử dụng dữ liệu',
  automated_personal_limit: 'Tự động áp dụng giới hạn cá nhân', editorial_note: 'Ghi chú biên tập',
  formula: 'Công thức', limitations: 'Giới hạn', measurement: 'Phép đo', measurements: 'Kết quả đo',
  value: 'Giá trị', unit: 'Đơn vị', basis_unit: 'Đơn vị quy đổi', country_of_origin: 'Nước xuất xứ',
  description_en: 'Mô tả tiếng Anh', record_kind: 'Loại bản ghi', sample_count: 'Số mẫu',
  source_row: 'Dòng dữ liệu gốc', source_row_number: 'Số dòng nguồn', source_sheet: 'Trang tính nguồn',
  source_table: 'Bảng nguồn', source_total_minus_displayed_bases_mg: 'Chênh lệch giữa tổng và các bazơ hiển thị (mg)',
  distribution: 'Phân bố', maximum: 'Lớn nhất', minimum: 'Nhỏ nhất', standard_error_of_mean: 'Sai số chuẩn của trung bình',
  total: 'Tổng', total_purines: 'Tổng purine', label_vi: 'Tên tiếng Việt', scope: 'Phạm vi',
  infer_absence: 'Suy luận sự vắng mặt', jurisdiction: 'Khu vực áp dụng', major_us_fda: 'Dị nguyên chính theo FDA Hoa Kỳ',
  matching: 'Quy tắc đối chiếu', parent_candidate_id: 'Mã nhóm cha dự kiến', terms: 'Thuật ngữ',
  behavior_vi: 'Cách xử lý', inputs: 'Dữ liệu đầu vào', metric: 'Chỉ số', operation: 'Phép tính',
  missing_or_ambiguous_outcome: 'Kết quả khi thiếu hoặc mơ hồ', verified_match_outcome: 'Kết quả khi đã xác minh',
  portion_invariant: 'Không đổi theo khẩu phần', target_bases: 'Cơ sở mục tiêu', condition_ids: 'Mã bệnh lý',
  use_vi: 'Cách dùng', assessment_paths: 'Các hướng đánh giá', contexts: 'Bối cảnh', srs_requirement: 'Yêu cầu SRS',
  automatic_sku_match: 'Tự động ghép SKU', clinical_approval: 'Phê duyệt chuyên môn', country_as_reported: 'Quốc gia theo báo cáo',
  eligibility: 'Điều kiện sử dụng', gi_mean: 'Chỉ số đường huyết trung bình', gi_uncertainty: 'Độ bất định của GI',
  available_carbohydrate_experimental_g: 'Carbohydrate khả dụng trong thử nghiệm (g)',
  experimental_portion_g: 'Khẩu phần thử nghiệm (g)', participants_count: 'Số người tham gia',
  study_reference_ids: 'Mã nghiên cứu tham khảo', review_reasons: 'Lý do cần rà soát', original_values: 'Giá trị ban đầu',
  source_review: 'Đối chiếu nguồn', checked_on: 'Ngày kiểm tra', corrected_fields: 'Trường đã sửa',
  eligibility_after_review: 'Điều kiện sau rà soát', evidence: 'Bằng chứng', finding_vi: 'Kết quả kiểm tra',
  initial_review_queue: 'Danh sách kiểm tra ban đầu', original_reasons: 'Lý do ban đầu', remaining_vi: 'Vấn đề còn lại',
  review_level: 'Cấp kiểm duyệt', source_scale: 'Thang đo nguồn', boundary_vi: 'Giới hạn áp dụng',
  left: 'Vế trái', right: 'Vế phải', missing_input: 'Thiếu đầu vào', per_profile: 'Theo từng hồ sơ',
  personal_comparison: 'So sánh cá nhân', unknown_profile_context: 'Chưa rõ bối cảnh hồ sơ',
  unresolved_conflict: 'Xung đột chưa giải quyết', aggregate_priority: 'Thứ tự ưu tiên tổng hợp',
  additional_inputs_by_target_basis: 'Đầu vào bổ sung theo cơ sở mục tiêu',
  available_carbohydrate_experimental_raw: 'Carbohydrate khả dụng trong thử nghiệm (gốc)',
  experimental_portion_raw: 'Khẩu phần thử nghiệm (gốc)', gi_mean_raw: 'GI trung bình (gốc)',
  gi_uncertainty_raw: 'Độ bất định của GI (gốc)', participants_raw: 'Người tham gia (gốc)',
  reference_food_and_period_raw: 'Thực phẩm tham chiếu và thời gian (gốc)', study_reference_raw: 'Nghiên cứu tham khảo (gốc)',
  rule_type: 'Loại quy tắc', required_inputs: 'Đầu vào bắt buộc', operator: 'Toán tử', effect_level: 'Mức tác động',
  threshold: 'Ngưỡng áp dụng', allowed_populations: 'Các nhóm đối tượng áp dụng',
  source_scopes: 'Phạm vi nguồn được phép', purpose: 'Mục đích',
}

const countries: Record<string, string> = {
  Japan: 'Nhật Bản', USA: 'Hoa Kỳ', China: 'Trung Quốc', Canada: 'Canada', Vietnam: 'Việt Nam',
  'Czech Republic': 'Cộng hòa Séc', 'Great Britain': 'Đảo Anh', Austria: 'Áo', Hungary: 'Hungary',
  Romania: 'Romania', Poland: 'Ba Lan',
}

export function fieldLabel(key: string) {
  return Object.hasOwn(labels, key) ? labels[key] : key.replaceAll('_', ' ')
}

export function formatFieldValue(field: string, value: string): string {
  return FIELD_VALUE_LABELS[field]?.[value] ?? value
}

function label(key: string) {
  return fieldLabel(key)
}

const purines = {
  total_four_purine_bases: 'Tổng 4 bazơ purine',
  adenine: 'Adenine',
  guanine: 'Guanine',
  hypoxanthine: 'Hypoxanthine',
  xanthine: 'Xanthine',
  uric_acid: 'Axit uric',
}
const stats = { minimum: 'Thấp nhất', maximum: 'Cao nhất', standard_error_of_mean: 'Sai số chuẩn của trung bình' }
const statuses: Record<string, string> = {
  not_reported: 'Không có số liệu', not_detected: 'Không phát hiện',
  trace: 'Lượng vết', unparsed_footnote: 'Cần kiểm tra chú thích',
}

const EFFECT_LEVEL_LABELS: Record<string, string> = {
  RED: 'Đỏ (Rủi ro cao)', red: 'Đỏ (Rủi ro cao)',
  YELLOW: 'Vàng (Cần lưu ý)', yellow: 'Vàng (Cần lưu ý)',
  INSUFFICIENT_DATA: 'Chưa đủ dữ liệu', insufficient_data: 'Chưa đủ dữ liệu',
  GREEN: 'Xanh (Chưa phát hiện cảnh báo)', green: 'Xanh (Chưa phát hiện cảnh báo)',
  NOT_EVALUATED: 'Chưa đánh giá',
}

const INPUT_LABELS: Record<string, string> = {
  allergen_identity: 'Mã dị nguyên đã khai báo',
  verified_allergen_observation: 'Bằng chứng dị nguyên đã xác minh trên nhãn',
  verified_composition: 'Số đo dinh dưỡng đã xác minh',
  sodium_mg: 'Hàm lượng natri (mg)',
  potassium_mg: 'Hàm lượng kali (mg)',
  portion_amount: 'Khẩu phần dự định dùng',
  compatible_basis: 'Cơ sở định lượng và đơn vị tương thích',
  personal_target: 'Mục tiêu cá nhân đã xác nhận',
  confirmed_daily_total: 'Tổng lượng đã dùng trong ngày',
  serving_not_in_total: 'Xác nhận khẩu phần chưa tính vào tổng ngày',
  matching_gi: 'Chỉ số GI khớp thực phẩm',
  available_carbohydrate: 'Carbohydrate khả dụng (g)',
  ckd_stage_and_therapy: 'Giai đoạn CKD và tình trạng điều trị',
  verified_body_weight_basis: 'Cân nặng phù hợp cơ sở tính',
  gout_confirmed_context: 'Xác nhận chẩn đoán gout',
}

const ELIGIBILITY_LABELS: Record<string, string> = {
  candidate_requires_food_match: 'Ứng viên cần khớp đúng thực phẩm',
  requires_source_review: 'Cần rà soát nguồn gốc',
  reviewed_non_glucose_scale: 'Đã rà soát (thang đo không phải glucose)',
}

const USE_LABELS: Record<string, string> = {
  candidate_alias_lookup: 'Tra cứu tên gọi / từ đồng nghĩa',
  label_evidence: 'Bằng chứng trên nhãn sản phẩm',
  explain_or_guard: 'Giải thích và cảnh báo an toàn',
  reference_only: 'Chỉ dùng để tham khảo',
  unit_conversion_reference: 'Tham khảo quy đổi đơn vị',
}

const FIELD_VALUE_LABELS: Record<string, Record<string, string>> = {
  unit: { none: 'Không có đơn vị' },
  language: { vi: 'Tiếng Việt', en: 'Tiếng Anh' },
  topic: {
    sodium: 'Natri & Huyết áp',
    food_allergen: 'Dị ứng thực phẩm',
    carbohydrate: 'Carbohydrate & Đường huyết',
    glycemic_load: 'Tải lượng đường huyết',
    ckd: 'Bệnh thận mạn (CKD)',
    gout: 'Gout & Purine',
    food_additives: 'Phụ gia thực phẩm',
    label_reading: 'Đọc nhãn thực phẩm',
    medical_reference: 'Tham chiếu y tế',
  },
  condition_ids: {
    hypertension: 'Tăng huyết áp',
    food_allergy: 'Dị ứng thực phẩm',
    diabetes: 'Đái tháo đường',
    gout: 'Gout',
    ckd: 'Bệnh thận mạn (CKD)',
  },
  usage: USE_LABELS,
  data_use: USE_LABELS,
  kind: {
    label_taxonomy: 'Phân loại ghi nhãn',
    label_guidance: 'Hướng dẫn đọc nhãn',
    clinical_boundary: 'Giới hạn lâm sàng',
    data_boundary: 'Giới hạn dữ liệu',
  },
  status: {
    source_checked_reference: 'Đã đối chiếu nguồn tham chiếu',
    approved_fixture: 'Mẫu đã duyệt',
  },
  metric: {
    allergen: 'Dị nguyên',
    sodium_mg: 'Natri (mg)',
    sodium: 'Natri',
    potassium_mg: 'Kali (mg)',
    potassium: 'Kali',
    protein_g: 'Chất đạm (g)',
    carbohydrate_g: 'Carbohydrate (g)',
    total_sugars_g: 'Đường tổng số (g)',
    phosphorus_mg: 'Phốt pho (mg)',
    purine: 'Purin',
    glycemic_load: 'Tải lượng đường huyết (GL)',
  },
  operator: {
    presence: 'Hiện diện trên nhãn',
    between: 'Trong khoảng',
    lt: 'Nhỏ hơn (<)',
    lte: 'Nhỏ hơn hoặc bằng (≤)',
    gt: 'Lớn hơn (>)',
    gte: 'Lớn hơn hoặc bằng (≥)',
    eq: 'Bằng (=)',
    approx_eq: 'Xấp xỉ (≈)',
    target: 'Mục tiêu',
    range_inclusive: 'Trong khoảng',
  },
  rule_type: {
    allergen_presence: 'Kiểm tra hiện diện dị nguyên',
    nutrient_limit: 'Giới hạn hàm lượng dinh dưỡng',
    daily_limit: 'Giới hạn tổng lượng trong ngày',
    qualitative: 'Đánh giá định tính',
  },
  effect_level: EFFECT_LEVEL_LABELS,
  aggregate_priority: EFFECT_LEVEL_LABELS,
  required_inputs: INPUT_LABELS,
  inputs: INPUT_LABELS,
  target_bases: {
    per_serving: 'Theo khẩu phần',
    per_day: 'Theo ngày',
    per_kg_day: 'Theo kg cân nặng mỗi ngày',
  },
  eligibility: ELIGIBILITY_LABELS,
  eligibility_after_review: ELIGIBILITY_LABELS,
}
type Reading = { status: string; value: string | number | null }
type Measurement = Reading & { distribution?: Record<string, Reading> }

function isPurineSet(data: unknown): data is Record<string, Measurement> {
  return !!data && typeof data === 'object' && 'total_four_purine_bases' in data &&
    Object.entries(data).every(([key, m]) => Object.hasOwn(purines, key) && m !== null &&
      typeof m === 'object' && 'status' in m && typeof m.status === 'string')
}

function ReadingValue({ reading }: { reading: Reading }) {
  if (reading.status === 'reported' && reading.value != null) {
    return <strong>{String(reading.value).replace('.', ',')}</strong>
  }
  return <span className="muted">{Object.hasOwn(statuses, reading.status) ? statuses[reading.status] : reading.status}</span>
}

function PurineTable({ data, unit }: { data: Record<string, Measurement>; unit: unknown }) {
  const rows = Object.entries(purines).filter(([key]) => Object.hasOwn(data, key))
  const ranges = rows.filter(([key]) => Object.values(data[key].distribution ?? {}).some(r => r.status !== 'not_reported'))
  return <div className="purine-results">
    <table>
      <caption>Kết quả đo</caption>
      <thead><tr><th scope="col">Chỉ tiêu</th><th scope="col">Giá trị{typeof unit === 'string' && unit && ` (${unit})`}</th></tr></thead>
      <tbody>{rows.map(([key, name]) => <tr key={key}>
        <th scope="row">{name}</th><td><ReadingValue reading={data[key]}/></td>
      </tr>)}</tbody>
    </table>
    {ranges.length > 0 && <details>
      <summary>Phân bố kết quả đo ({ranges.length} chỉ tiêu)</summary>
      {ranges.map(([key, name]) => <dl key={key}>
        <dt>{name}</dt>
        {Object.entries(stats).map(([stat, title]) => {
          const reading = data[key].distribution?.[stat]
          return reading && <dd key={stat}><span>{title}</span><ReadingValue reading={reading}/></dd>
        })}
      </dl>)}
    </details>}
  </div>
}

function Value({ field, value }: { field: string; value: unknown }) {
  if (value == null || value === '') return <span className="muted">Chưa có dữ liệu</span>
  if (typeof value === 'boolean') return <>{value ? 'Có' : 'Không'}</>
  if (Array.isArray(value)) return value.length ? <ul>{value.map((entry, index) =>
    <li key={index}><Value field={field} value={entry} /></li>)}</ul> : <>Danh sách trống</>
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    if (!entries.length) return <>Chưa có dữ liệu</>
    const fields = <dl>{entries.map(([key, entry]) => <div key={key}>
      <dt>{label(key)}</dt><dd><Value field={key} value={entry} /></dd>
    </div>)}</dl>
    return entries.length > 3 || field === 'distribution'
      ? <details><summary>Xem chi tiết ({entries.length})</summary>{fields}</details> : fields
  }
  const text = String(value)
  if (field === 'record_kind' && text === 'food') return <>Thực phẩm</>
  if (field === 'record_kind' && text === 'alcoholic_beverage') return <>Đồ uống có cồn</>
  if (field === 'method' && text === 'HPLC') return <>Sắc ký lỏng hiệu năng cao (HPLC)</>
  if (['country', 'country_of_origin', 'country_as_reported'].includes(field)) {
    return <>{text.split(', ').map(c => Object.hasOwn(countries, c) ? countries[c] : c).join(', ')}</>
  }
  if (field === 'status' && text === 'not_reported') return <>Không được báo cáo</>
  if (field === 'status' && text === 'reported') return <>Đã báo cáo</>
  const mapped = FIELD_VALUE_LABELS[field]?.[text]
  if (mapped) return <span title={text}>{mapped}</span>
  return <>{text}</>
}

function isEmptyValue(value: unknown): boolean {
  if (value == null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

export function KnowledgeBody({
  body,
  title = 'Nội dung phiên bản hiện tại',
  allowRaw = true,
  hideTitle = false,
  omitEmpty = false,
}: {
  body: Record<string, unknown>
  title?: string
  allowRaw?: boolean
  hideTitle?: boolean
  omitEmpty?: boolean
}) {
  const id = useId()
  const [raw, setRaw] = useState(false)
  const results = isPurineSet(body.measurements) ? body.measurements : null
  const fields = Object.entries(body).filter(([key, value]) => {
    if (results && key === 'measurements') return false
    if (omitEmpty && isEmptyValue(value)) return false
    return true
  })
  const showHeader = !hideTitle || allowRaw
  return <section className="knowledge-body" aria-labelledby={showHeader ? id : undefined} aria-label={showHeader ? undefined : title}>
    {showHeader && <div className="row">
      <h3 id={id}>{title}</h3>
      {allowRaw && <button type="button" aria-controls={id + '-content'} onClick={() => setRaw(!raw)}>
        {raw ? 'Xem dạng bảng' : 'Xem dữ liệu gốc (JSON)'}
      </button>}
    </div>}
    <div id={id + '-content'}>
      {raw ? <pre>{JSON.stringify(body, null, 2)}</pre> : <>
        {results && <PurineTable data={results} unit={body.basis_unit}/>}
        {fields.length > 0 ? (
        <table aria-labelledby={showHeader ? id : undefined} aria-label={showHeader ? undefined : title}>
          {results && <caption>Thông tin mẫu và nguồn dữ liệu</caption>}
          <thead><tr><th scope="col">Thông tin</th><th scope="col">Giá trị</th></tr></thead>
          <tbody>{fields.map(([key, value]) => <tr key={key}>
            <th scope="row" title={key}>{label(key)}</th>
            <td><Value field={key} value={value} /></td>
          </tr>)}</tbody>
        </table>
      ) : !results && !omitEmpty && <p>Phiên bản này chưa có nội dung.</p>}
      </>}
    </div>
  </section>
}
