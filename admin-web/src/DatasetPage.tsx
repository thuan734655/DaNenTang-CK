import { useEffect, useState } from 'react'
import { apiRequest, type AdminMeResponse } from './api'

interface Dataset { dataset_key: string; label: string; max_bytes: number }
interface DatasetIssue { code: string; path: string; pointer: string; line: number | null }
interface DatasetUpload {
  upload_id: string; state: string; sha256: string; batch_id: number | null; created_at: string;
  report: { valid?: boolean; version?: string; counts?: Record<string, number>; errors?: DatasetIssue[]; rows?: number };
}
const states: Record<string, string> = { uploaded: 'Đã tải lên', validating: 'Đang kiểm tra', invalid: 'Có lỗi', validated: 'Hợp lệ — chờ nhập', imported: 'Đã nhập staging' };

/** Feature route /datasets mounted inside the shared admin-web shell. */
export function DatasetPage({ me }: { me: AdminMeResponse }) {
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [selected, setSelected] = useState('medical-reference');
  const [file, setFile] = useState<File | null>(null);
  const [items, setItems] = useState<DatasetUpload[]>([]);
  const [current, setCurrent] = useState<DatasetUpload | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('');
  const canWrite = me.roles.some(role => ['system_admin', 'dataset_editor'].includes(role));

  async function history(cursor = 0) {
    const result = await apiRequest<{ items: DatasetUpload[]; next_cursor: number | null }>(`/dataset-uploads?cursor=${cursor}`);
    setItems(previous => cursor ? [...previous, ...result.items] : result.items);
    setNext(result.next_cursor);
  }
  async function run(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : 'Không thực hiện được yêu cầu.'); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    void run(async () => {
      const result = await apiRequest<{ items: Dataset[]; storage_mode: string }>('/datasets');
      setDatasets(result.items); setMode(result.storage_mode);
      await history();
    });
  }, []);
  async function upload() {
    if (!file) return;
    const dataset = datasets.find(item => item.dataset_key === selected);
    if (!dataset || file.size > dataset.max_bytes) throw new Error('Gói vượt giới hạn 16 MiB.');
    setCurrent(await apiRequest<DatasetUpload>(`/dataset-uploads?dataset_key=${encodeURIComponent(selected)}`, {
      method: 'POST', contentType: 'application/zip', body: file,
    }));
    await history();
  }
  async function action(command: 'validate' | 'import') {
    if (!current) return;
    setCurrent(await apiRequest<DatasetUpload>(`/dataset-uploads/${current.upload_id}/${command}`, { method: 'POST' }));
    await history();
  }
  return <>
    <header>
      <div>
        <h1>Dataset bệnh lý</h1>
        <span className="muted">Nạp nguồn tham chiếu cho năm nhóm bệnh. Dữ liệu staging cần được duyệt trước khi phát hành.</span>
      </div>
    </header>
    {mode === 'memory_dev' && <div role="status" className="banner">Môi trường thử dùng bộ nhớ tạm. Dữ liệu mất khi khởi động lại backend.</div>}
    {error && <div role="alert" className="banner error">{error}</div>}
    <section className="card" aria-labelledby="upload-title"><h2 id="upload-title">Tải gói dữ liệu</h2>
      {canWrite ? <form className="upload" onSubmit={event => { event.preventDefault(); void run(upload); }}>
        <label>Loại dataset<select value={selected} onChange={event => setSelected(event.target.value)} disabled={busy}>
          {datasets.map(dataset => <option key={dataset.dataset_key} value={dataset.dataset_key}>{dataset.label}</option>)}
        </select></label>
        <label>Gói ZIP có manifest (tối đa 16 MiB)<input type="file" accept=".zip,application/zip" disabled={busy} onChange={event => setFile(event.target.files?.[0] ?? null)}/></label>
        <button className="primary" disabled={busy || !file || !datasets.length}>Tải lên</button>
      </form> : <p>Bạn có quyền xem. Việc tải và nhập cần vai trò biên tập dataset.</p>}
    </section>
    {busy && <p role="status">Đang xử lý…</p>}
    {current && <section className="card" aria-labelledby="detail-title"><h2 id="detail-title">Kết quả lô đang chọn</h2>
      <p><strong>{states[current.state] ?? current.state}</strong>{current.batch_id && ` · Batch ${current.batch_id}`} · Phiên bản {current.report.version ?? 'chưa kiểm tra'}</p>
      <details><summary>Định danh và checksum</summary><p>{current.upload_id}</p><code>{current.sha256}</code></details>
      {canWrite && <div className="actions">
        <button disabled={busy || current.state !== 'uploaded'} onClick={() => void run(() => action('validate'))}>Kiểm tra dữ liệu</button>
        <button disabled={busy || current.state !== 'validated'} onClick={() => void run(() => action('import'))}>Nhập staging</button>
      </div>}
      <p><a href={`/v1/admin/dataset-uploads/${current.upload_id}/report`}>Tải báo cáo JSON</a></p>
      {current.report.counts && Object.keys(current.report.counts).length > 0 && (
        <table className="dataset-counts" aria-label="Số lượng theo loại dữ liệu của lô đang chọn">
          <thead>
            <tr><th scope="col">Loại dữ liệu</th><th scope="col">Số lượng</th></tr>
          </thead>
          <tbody>
            {Object.entries(current.report.counts).map(([kind, count]) => (
              <tr key={kind}>
                <th scope="row">{kind}</th>
                <td>{count.toLocaleString('vi-VN')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!current.report.errors?.length && <div className="scroll" tabIndex={0}><table><caption>Lỗi cần sửa trong gói dữ liệu</caption><thead><tr><th>Tệp</th><th>Dòng / vị trí</th><th>Mã lỗi</th></tr></thead><tbody>
        {current.report.errors.map((issue, index) => <tr key={index}><td>{issue.path}</td><td>{issue.line ?? '—'} {issue.pointer}</td><td>{issue.code}</td></tr>)}
      </tbody></table></div>}
      {current.state === 'invalid' && <p>Sửa dữ liệu rồi tải thành một lô mới để giữ lịch sử kiểm tra.</p>}
    </section>}
    <section className="card" aria-labelledby="history-title"><h2 id="history-title">Lịch sử tải và nhập</h2>
      <button disabled={busy} onClick={() => void run(() => history())}>Làm mới</button>
      {!items.length && !busy ? <p className="empty">Chưa có lô dữ liệu.</p> : <div className="scroll" tabIndex={0}><table><thead><tr><th>Thời gian</th><th>Phiên bản</th><th>Trạng thái</th><th>Batch</th><th>Chi tiết</th></tr></thead><tbody>
        {items.map(item => <tr key={item.upload_id}><td>{new Date(item.created_at).toLocaleString('vi-VN')}</td><td>{item.report.version ?? '—'}</td><td>{states[item.state] ?? item.state}</td><td>{item.batch_id ?? '—'}</td><td><button disabled={busy} onClick={() => void run(async () => setCurrent(await apiRequest<DatasetUpload>(`/dataset-uploads/${item.upload_id}`)))}>Xem lô</button></td></tr>)}
      </tbody></table></div>}
      {next !== null && <button disabled={busy} onClick={() => void run(() => history(next))}>Xem thêm</button>}
    </section>
  </>;
}
