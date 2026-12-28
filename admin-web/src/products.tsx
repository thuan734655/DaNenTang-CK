import {useEffect,useRef,useState,type FormEvent} from 'react'
import {ArrowLeft,ChevronRight,FileText,Plus,Search,Trash2,Save,History,PenLine} from 'lucide-react'
import {api,apiRequest,ApiError,type AdminMeResponse} from './api'
import type {components} from './api.generated'
import './products.css'

type S=components['schemas']
type Version=S['Snapshot']
type Nutrient=S['Nutrient']
type Allergen=S['Declaration']
type Draft=S['Draft']
type Units=Record<string,string>
type Details={basis?:{kind:Draft['basis_kind'],value:string,unit:Draft['basis_unit'],display?:string},label_evidence?:{pdf_page:number,areas:string},reason?:string}
const states={draft:'Bản nháp',discarded:'Đã hủy',published:'Đã công bố',needs_verification:'Cần xác minh',withdrawn:'Đã thu hồi',replaced:'Đã thay thế'}
const checks: Record<string,string>={catalog_verified:'Đã xác minh trong kho',reconciled:'Đã đối soát',label_verified:'Đã đối chiếu nhãn',unverified:'Chưa xác minh',conflict:'Xung đột',missing:'Thiếu dữ liệu'}
const inherited=(status:string)=>status==='catalog_verified'||status==='reconciled'
const nutrients:Units={sodium:'Natri',protein:'Đạm',energy:'Năng lượng',fat:'Chất béo',saturated_fat:'Chất béo bão hòa',cholesterol:'Cholesterol',carbohydrate:'Carbohydrate',total_sugars:'Tổng đường',fiber:'Chất xơ',potassium:'Kali',calcium:'Canxi',zinc:'Kẽm',magnesium:'Magiê',phosphorus:'Phốt pho'}
const food:Units={soy:'Đậu nành',milk:'Sữa',egg:'Trứng',peanut:'Đậu phộng',fish:'Cá',wheat:'Lúa mì',sesame:'Mè',tree_nuts:'Hạt cây',crustacean:'Giáp xác'}
const observations={contains:'Có chứa',may_contain:'Có thể chứa',no_label_evidence:'Không thấy trên nhãn'}
const url=(sku:string)=>'/products/'+encodeURIComponent(sku)
const empty:Nutrient={key:'sodium',amount:null,unit:'mg',status:'missing'}
const SAMPLE_SKU:{
  fields:Record<string,string>
  source_url:string
  sha256:string
  nutrients:Nutrient[]
  allergens:Allergen[]
}={
  fields:{
    product_id:'VN-8934614031216',
    market:'VN',
    gtin:'8934614031216',
    name:'Sữa đậu nành Fami Canxi',
    brand:'Fami',
    variant:'Vị sô cô la, hộp giấy 200 mL',
    pack:'200 mL',
    manufacturer_revision:'CS36H-AOP9-140725',
    issuer:'Công ty Cổ phần Đường Quảng Ngãi / Vinasoy',
    page:'21',
    area:'Mặt giữa dưới ghi dung tích. Cột hẹp bên trái có thành phần, dị nguyên và mã vạch. Bảng dinh dưỡng ở cột phải.',
    basis_kind:'per_100_ml',
    basis_amount:'100',
    basis_unit:'mL',
    display:'',
    ingredients:[
      'nước',
      'dịch đậu nành hạt (40%)',
      'đường',
      'bột kem thực vật',
      'bột cacao (0,47%)',
      'canxi (0,18%), gồm tricalci phosphat và canxi từ tảo biển',
      'hương sô cô la giống tự nhiên và hương liệu giống tự nhiên',
      'chất ổn định (471, 418, 407, 500(ii))',
      'muối',
      'vitamin A, D3, B6, B9, B12 và khoáng chất magiê, kẽm',
    ].join('\n'),
    reason:'Nhập lại SKU Sữa đậu nành Fami Canxi từ nhãn gốc',
  },
  source_url:'https://qns.com.vn/upload/product/1-tcb-27ns-snd-fami-canxi-vi-so-co-la-1759129634.pdf',
  sha256:'580714b4a2f63115ff460edbd1e8bd445fdd711893e2142666a0d7c075e26f2e',
  nutrients:[
    {key:'energy',unit:'kcal',amount:'63',status:'label_verified'},
    {key:'protein',unit:'g',amount:'2.0',status:'label_verified'},
    {key:'fat',unit:'g',amount:'1.8',status:'label_verified'},
    {key:'cholesterol',unit:'mg',amount:'0',status:'label_verified'},
    {key:'carbohydrate',unit:'g',amount:'9.4',status:'label_verified'},
    {key:'total_sugars',unit:'g',amount:'9.3',status:'label_verified'},
    {key:'sodium',unit:'mg',amount:'35',status:'label_verified'},
    {key:'calcium',unit:'mg',amount:'80',status:'label_verified'},
    {key:'zinc',unit:'mcg',amount:'380',status:'label_verified'},
    {key:'magnesium',unit:'mg',amount:'18',status:'label_verified'},
    {key:'vitamin_a',unit:'IU',amount:'160',status:'label_verified'},
    {key:'vitamin_d3',unit:'IU',amount:'48',status:'label_verified'},
    {key:'vitamin_b6',unit:'mcg',amount:'160',status:'label_verified'},
    {key:'vitamin_b9',unit:'mcg',amount:'32',status:'label_verified'},
    {key:'vitamin_b12',unit:'mcg',amount:'0.23',status:'label_verified'},
    {key:'potassium',unit:'mg',amount:null,status:'missing'},
    {key:'phosphorus',unit:'mg',amount:null,status:'missing'},
    {key:'saturated_fat',unit:'g',amount:null,status:'missing'},
  ],
  allergens:[{key:'soy',observation:'contains',text:'Có chứa đậu nành'}],
}
function Tag({value}:{value:Version['status']}){return <span className={'pill '+value}>{states[value]}</span>}
function Editor({version:v,next,units,cancel,saved}:{version?:Version,next:number,units:Units,cancel:()=>void,saved:(id:string,text:string)=>Promise<void>}){
  const d=v?.details as Details|undefined
  const [source,setSource]=useState(v?.source_url??'')
  const [hash,setHash]=useState(v?.sha256??'')
  const [confirmed,confirm]=useState(false)
  const sameHash=!!hash&&hash===v?.sha256&&source.trim()!==v.source_url
  const [rows,setRows]=useState<Nutrient[]>(()=>v?v.fields.filter(f=>f.kind==='nutrient').map(f=>({
    key:f.key,unit:f.unit!,amount:f.amount,status:f.status as Nutrient['status']
  })):[empty])
  const [warnings,warn]=useState<Allergen[]>(()=>v?v.fields.filter(f=>f.kind==='allergen').map(f=>({
    key:f.key,observation:f.observation as Allergen['observation'],text:f.text||''
  })):[])
  const [error,fail]=useState('')
  const [busy,wait]=useState(false)
  const formRef=useRef<HTMLFormElement>(null)
  const send=useWrite()
  function fillSample(){
    const form=formRef.current
    if(!form)return
    for(const [name,value] of Object.entries(SAMPLE_SKU.fields)){
      const el=form.elements.namedItem(name) as HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement|null
      if(el){
        el.value=value
        if('setCustomValidity' in el)el.setCustomValidity('')
      }
    }
    setSource(SAMPLE_SKU.source_url)
    setHash(SAMPLE_SKU.sha256)
    confirm(false)
    setRows(SAMPLE_SKU.nutrients.map(r=>({...r})))
    warn(SAMPLE_SKU.allergens.map(a=>({...a})))
    fail('')
  }
  function update(index:number,patch:Partial<Nutrient>){
    setRows(rows.map((row,i)=>i===index?{...row,...patch}:row))
  }
  function change(index:number,patch:Partial<Allergen>){
    warn(warnings.map((row,i)=>i===index?{...row,...patch}:row))
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const editor=e.currentTarget
    const form=new FormData(editor)
    const get=(key:string)=>String(form.get(key)??'').trim()
    const code=get('gtin')
    const digits=[...code.padStart(14,'0')]
    function invalid(name:string,message:string){
      const el=editor.elements.namedItem(name) as HTMLInputElement
      el.setCustomValidity(message);el.reportValidity();fail(message)
      el.setCustomValidity('')
    }
    if(!Number(code)||digits.reduce((n,c,i)=>n+Number(c)*(i%2?1:3),0)%10)return invalid('gtin','Mã GTIN sai chữ số kiểm tra.')
    const kind=get('basis_kind') as Draft['basis_kind']
    const unit=get('basis_unit') as Draft['basis_unit']
    const amount=get('basis_amount').replace(',','.')
    if(!(Number(amount)>0)||kind.startsWith('per_100')&&Number(amount)!==100)return invalid('basis_amount','Lượng phải khớp cơ sở dinh dưỡng.')
    if(kind.startsWith('per_100')&&unit!==(kind==='per_100_g'?'g':'mL'))return invalid('basis_unit','Đơn vị phải khớp cơ sở dinh dưỡng.')
    if(new Set(rows.map(n=>n.key)).size!==rows.length||new Set(warnings.map(a=>a.key)).size!==warnings.length)return fail('Không nhập trùng chất dinh dưỡng hoặc dị nguyên.')
    const body:Draft={
      reason:get('reason'),expected_revision:v?.revision??0,name:get('name'),brand:get('brand'),variant:get('variant'),pack:get('pack'),gtin:code,
      basis_amount:amount,basis_kind:kind,basis_unit:unit,display:get('display')||null,
      source_url:get('source_url'),issuer:get('issuer'),page:Number(get('page')),area:get('area'),
      sha256:get('sha256')||null,confirm_same_document:sameHash&&confirmed,manufacturer_revision:get('manufacturer_revision')||null,
      nutrients:rows.map(r=>({...r,amount:r.amount?.replace(',','.')??null})),allergens:warnings,
      ingredients:get('ingredients').split('\n').map(s=>s.trim()).filter(Boolean)
    }
    fail('');wait(true)
    try{
      const result=v?await send(url(v.product_id)+'/labels',body):
        await send('/products',{...body,product_id:get('product_id'),market:get('market')})
      await saved(result.product_id,'Đã lưu bản nháp v'+result.revision)
    }catch(e){fail((e as Error).message)}
    finally{wait(false)}
  }
  const numeric='[0-9]{1,10}([.,][0-9]{1,8})?'
  return <form ref={formRef} onSubmit={submit} className="products editor"
    onInvalid={e=>{
      const el=e.target as HTMLInputElement
      el.setCustomValidity('')
      const title=el.labels?.[0]?.firstChild?.textContent?.trim()||'Trường này'
      el.setCustomValidity(el.validity.valueMissing?'Vui lòng nhập '+title.toLowerCase()+'.':title+' không hợp lệ.')
    }}
    onInput={e=>{
      const el=e.target as HTMLInputElement
      el.setCustomValidity('')
      if(['gtin','source_url','issuer','page','area','sha256','basis_kind','basis_unit','basis_amount'].includes(el.name)){
        setRows(old=>old.map(n=>inherited(n.status)||n.status==='label_verified'?{...n,status:'unverified'}:n))
      }
    }}>
    <header><div><h1>{v?'Tạo bản sửa v'+next:'Tạo SKU'}</h1><small>{v?v.product_id+' · Dựa trên v'+v.revision+'. Bản cũ vẫn được lưu trong lịch sử.':'Nhãn mới được lưu ở trạng thái bản nháp.'}</small></div>{!v&&<button type="button" disabled={busy} onClick={fillSample}><FileText/>Điền dữ liệu mẫu</button>}</header>
    <section><h2>Thông tin sản phẩm</h2><div className="inputs">
      {!v&&<><label>Mã SKU<input required name="product_id" maxLength={80} pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]*" placeholder="VD: NG-001"/></label>
      <label>Thị trường<input required name="market" defaultValue="VN" pattern="[A-Z]{2}"/></label></>}
      <label>GTIN<input name="gtin" required inputMode="numeric" pattern="[0-9]{8}|[0-9]{12,14}" defaultValue={v?.gtin}/></label>
      <label>Tên sản phẩm<input name="name" required defaultValue={v?.name}/></label>
      <label>Thương hiệu<input name="brand" required defaultValue={v?.brand}/></label>
      <label>Biến thể<input name="variant" required defaultValue={v?.variant}/></label>
      <label>Bao gói<input name="pack" required defaultValue={v?.pack} placeholder="200 mL"/></label>
      <label>Mã nhãn hãng (tùy chọn)<input name="manufacturer_revision" defaultValue={v?.manufacturer_revision||''}/></label>
    </div></section>
    <section><h2>Bằng chứng nhãn</h2><div className="inputs">
      <label>Đường dẫn PDF<input type="url" required name="source_url" pattern="https://.+" placeholder="https://…" value={source} onChange={e=>{setSource(e.target.value);setHash('');confirm(false)}}/></label>
      <label>Đơn vị phát hành<input name="issuer" required defaultValue={v?.issuer}/></label>
      <label>Trang PDF<input type="number" required name="page" min={1} max={100000} defaultValue={d?.label_evidence?.pdf_page}/></label>
      <label>Vùng hoặc tọa độ trên trang<input name="area" required defaultValue={d?.label_evidence?.areas} placeholder="Bảng bên phải, dòng 2–8"/></label>
      <label>SHA-256 (tùy chọn)<input name="sha256" pattern="[a-f0-9]{64}" value={hash} onChange={e=>{setHash(e.target.value);confirm(false)}}/></label>
      {sameHash&&<label><input type="checkbox" required checked={confirmed} onChange={e=>confirm(e.target.checked)}/>Tôi đã kiểm tra PDF mới có cùng nội dung với tài liệu trước.</label>}
    </div></section>
    <section><h2>Dinh dưỡng</h2>
      <div className="inputs"><label>Cơ sở<select name="basis_kind" defaultValue={d?.basis?.kind}>
        <option value="per_100_g">Trên 100 g</option><option value="per_100_ml">Trên 100 mL</option>
        <option value="per_serving">Một khẩu phần</option><option value="per_package">Một gói</option></select></label>
        <label>Lượng cơ sở<input required name="basis_amount" inputMode="decimal" pattern={numeric} defaultValue={d?.basis?.value||100}/></label>
        <label>Đơn vị cơ sở<select name="basis_unit" defaultValue={d?.basis?.unit}><option>g</option><option>mL</option></select></label>
        <label>Mô tả khẩu phần (tùy chọn)<input name="display" defaultValue={d?.basis?.display||''}/></label>
      </div>
      <p>Chọn “Thiếu dữ liệu” khi nhãn không ghi giá trị. Chỉ nhập 0 khi nhãn ghi rõ 0.</p>
      {rows.map((r,i)=><div className="line" key={i}>
        <label>Chất dinh dưỡng<select value={r.key} onChange={e=>update(i,{key:e.target.value,unit:units[e.target.value],status:'missing',amount:null})}>
          {Object.keys(units).map(k=><option key={k} value={k}>{nutrients[k]||k}</option>)}</select></label>
        <label>Giá trị ({r.unit})<input inputMode="decimal" pattern={numeric} required={r.status!=='missing'} value={r.amount??''}
          onChange={e=>update(i,{amount:e.target.value||null,status:!e.target.value?'missing':r.status==='conflict'?'conflict':'unverified'})}/></label>
        <label>Trạng thái<select value={r.status} onChange={e=>update(i,{status:e.target.value as Nutrient['status'],amount:e.target.value==='missing'?null:r.amount})}>
          {Object.entries(checks).filter(([k])=>!inherited(k)||r.status===k).map(([k,t])=><option key={k} value={k}>{t}</option>)}</select></label>
        <button type="button" aria-label={'Xóa chất '+(i+1)} disabled={rows.length===1} onClick={()=>setRows(rows.filter((_,j)=>j!==i))}><Trash2/></button>
      </div>)}
      <button type="button" disabled={rows.length>=Object.keys(units).length} onClick={()=>{
        const key=Object.keys(units).find(k=>!rows.some(r=>r.key===k))!
        setRows([...rows,{...empty,key,unit:units[key]}])
      }}><Plus/>Thêm chất</button>
    </section>
    <section><h2>Thành phần và dị nguyên</h2>
      <label>Thành phần, mỗi dòng một mục<textarea name="ingredients" rows={3} defaultValue={v?.fields.filter(f=>f.kind==='ingredient').map(f=>f.text).join('\n')}/></label>
      <datalist id="allergens">{Object.entries(food).map(([k,t])=><option key={k} value={k}>{t}</option>)}</datalist>
      {warnings.map((a,i)=><div className="line" key={i}>
        <label>Mã dị nguyên<input list="allergens" required pattern="[a-z][a-z0-9_\-]*" value={a.key} onChange={e=>change(i,{key:e.target.value})}/></label>
        <label>Khai báo<select value={a.observation} onChange={e=>change(i,{observation:e.target.value as Allergen['observation']})}>{Object.entries(observations).map(([k,t])=><option key={k} value={k}>{t}</option>)}</select></label>
        <label>Nội dung nhãn<input required value={a.text} onChange={e=>change(i,{text:e.target.value})}/></label>
        <button type="button" aria-label={'Xóa dị nguyên '+(i+1)} onClick={()=>warn(warnings.filter((_,j)=>i!==j))}><Trash2/></button>
      </div>)}
      <button type="button" onClick={()=>warn([...warnings,{key:'',observation:'contains',text:''}])}><Plus/>Thêm dị nguyên</button>
    </section>
    <section><label>Lý do lưu phiên bản<input required maxLength={255} name="reason"/></label>
      {error&&<p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={cancel}>Quay lại</button>
      <button disabled={busy} className="primary"><Save/>{busy?'Đang lưu…':'Lưu nháp'}</button></footer></section>
  </form>
}
function useWrite<T=S['Saved']>(){
  const last=useRef({key:'',id:''})
  return (path:string,body:unknown)=>{
    const key=path+JSON.stringify(body)
    if(key!==last.current.key)last.current={key,id:crypto.randomUUID()}
    return apiRequest<T>(path,{body,requestId:last.current.id})
  }
}

function ReviewPanel({v,publication,latest,reviewer,refresh}:{
  v:Version,publication:number|null,latest:boolean,reviewer:boolean,refresh:(notice:string)=>Promise<void>
}){
  const actions={approved:'Công bố nhãn',needs_verification:'Yêu cầu xác minh lại',withdraw:'Thu hồi sản phẩm'}
  const [choice,choose]=useState<keyof typeof actions>('approved')
  const [busy,wait]=useState(false)
  const [error,fail]=useState('')
  const dialog=useRef<HTMLDialogElement>(null)
  const send=useWrite<S['Publication']>()
  function start(action:keyof typeof actions){
    choose(action);fail('');dialog.current?.showModal()
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const form=new FormData(e.currentTarget)
    const body={reason:String(form.get('reason')).trim(),expected_revision:v.revision,
      expected_publication_id:publication,fingerprint:v.fingerprint}
    const until=choice==='approved'?new Date(String(form.get('until'))):null
    if(until&&!(until.getTime()>Date.now()))return fail('Hạn xác minh phải ở tương lai.')
    wait(true);fail('')
    try{
      const result=choice==='withdraw'
        ?await send(url(v.product_id)+'/withdraw',{...body,label_id:v.label_id})
        :await send('/labels/'+v.label_id+'/reviews',{...body,verdict:choice,verify_until:until?.toISOString()})
      dialog.current?.close()
      await refresh(states[result.state]+' · v'+v.revision+' · #'+result.publication_id)
    }catch(err){
      if(err instanceof ApiError&&err.status===409){
        dialog.current?.close()
        await refresh('Dữ liệu đã thay đổi. Đã tải lại lịch sử, hãy kiểm tra trước khi tiếp tục.')
      }else fail((err as Error).message)
    }finally{wait(false)}
  }
  const live=v.status==='published'||v.status==='needs_verification'
  return <section className="review">
    <h2>Đối chiếu bằng chứng</h2>
    <small>SHA-256 của nhãn</small><code>{v.fingerprint}</code>
    <details><summary>Bằng chứng theo trường ({v.fields.length})</summary>
      {v.fields.map((f,i)=><p key={i}><b>{nutrients[f.key]||food[f.key]||f.key}</b> · {checks[f.status]||f.status}
        <small>{f.text} {f.observation} {f.basis_amount&&' / '+f.basis_amount+' '+f.basis_unit}</small>
        {f.evidence?.length?f.evidence.map((item,j)=><small key={j}>
          {item.url.startsWith('https://')?<a href={item.url} target="_blank" rel="noreferrer">{item.source}</a>:item.source}
          {' · '}{item.locator} {String(item.details.area??item.details.areas??'')}
        </small>):<small>Không có bằng chứng</small>}
      </p>)}
    </details>
    {v.decisions.length>0&&<h2>Lịch sử quyết định</h2>}
    {v.decisions.map(d=><div key={d.publication_id}><b>#{d.publication_id} · {states[d.state]}</b>
      <small>{d.actor} · {new Date(d.changed_at).toLocaleString('vi-VN')}</small>
      {d.state==='published'&&<small>Hạn xác minh {new Date(d.verify_until).toLocaleString('vi-VN')}</small>}
      <p>{d.reason}</p>{d.request_id&&<small>Request ID · {d.request_id}</small>}</div>)}
    {reviewer&&<div className="row">
      {((latest&&v.status==='draft')||v.status==='needs_verification')&&<button className="primary" onClick={()=>start('approved')}>{actions.approved}</button>}
      {v.status==='published'&&<button onClick={()=>start('needs_verification')}>{actions.needs_verification}</button>}
      {live&&<button className="danger" onClick={()=>start('withdraw')}>{actions.withdraw}</button>}
    </div>}
    <dialog ref={dialog} onCancel={e=>{if(busy)e.preventDefault()}} onClose={()=>dialog.current?.querySelector('form')?.reset()}>
      <form onSubmit={submit}><h2>{actions[choice]} · v{v.revision}</h2>
        <b>{v.name} · {v.product_id}</b>
        {choice==='approved'?<>
          <label>Hạn xác minh (giờ địa phương)<input required type="datetime-local" name="until"/></label>
          <label className="row"><input type="checkbox" required/>Đã đối chiếu nhãn và bằng chứng</label>
        </>:<p>{choice==='withdraw'?'Sản phẩm sẽ biến mất khỏi tra cứu trực tuyến. Lịch sử vẫn được giữ.':'Ứng dụng sẽ đánh dấu nhãn cần xác minh lại.'}</p>}
        <label>Lý do quyết định<input required name="reason" maxLength={255} pattern=".*\S.*"/></label>
        {error&&<p role="alert">{error}</p>}
        <div className="row"><button type="button" disabled={busy} onClick={()=>dialog.current?.close()}>Quay lại</button>
          <button className={choice==='withdraw'?'danger':'primary'} disabled={busy}>Xác nhận quyết định</button></div>
      </form>
    </dialog>
  </section>
}

export function Products({me}:{me:AdminMeResponse}){
  const roles=me.roles
  const edit=roles.some(r=>['catalog_editor','system_admin'].includes(r))
  const [filters,filter]=useState('')
  const [cursors,move]=useState([''])
  const [list,setList]=useState<S['Page']>()
  const [versions,show]=useState<Version[]>([])
  const [publication,setPublication]=useState<number|null>(null)
  const [index,pick]=useState(0)
  const [mode,screen]=useState<'list'|'details'|'form'>('list')
  const [error,fail]=useState('')
  const [note,notify]=useState('')
  const [savedSku,setSavedSku]=useState('')
  const [busy,wait]=useState(false)
  const [units,options]=useState<Units>({})
  const [reload,retry]=useState(0)
  const dialog=useRef<HTMLDialogElement>(null)
  const send=useWrite()
  const current=versions[index]
  const active=versions.findIndex(v=>v.status!=='discarded')
  useEffect(()=>{
    if(mode!=='list')return
    const ctrl=new AbortController()
    setList(undefined);fail('')
    Promise.all([api<S['Page']>('/products?limit=10&cursor='+encodeURIComponent(cursors.at(-1)!)+'&'+filters,undefined,ctrl.signal),
      api<Units>('/product-options',undefined,ctrl.signal)]).then(([page,u])=>{setList(page);options(u)})
      .catch(e=>{if(!ctrl.signal.aborted)fail(e.message)})
    return ()=>ctrl.abort()
  },[filters,cursors,mode,reload])
  async function open(sku:string,notice=''){
    wait(true);fail('');notify(mode==='form'?notice:'')
    if(mode==='form')setSavedSku(sku)
    try{
      const result=await api<S['History']>(url(sku))
      setSavedSku('')
      setPublication(result.publication_id)
      show(result.versions)
      pick(Math.max(0,result.versions.findIndex(v=>v.status!=='discarded')))
      screen('details')
      notify(notice)
    }
    catch(e){fail((e as Error).message)}
    finally{wait(false)}
  }
  function back(){show([]);pick(0);screen('list');notify('');fail('')}
  async function discard(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const reason=new FormData(e.currentTarget).get('reason')
    wait(true);fail('')
    try{
      await send('/labels/'+current.label_id+'/discard',{reason,expected_revision:current.revision})
      dialog.current?.close()
      await open(current.product_id,'Đã hủy bản nháp v'+current.revision)
    }catch(e){dialog.current?.close();fail((e as Error).message)}
    finally{wait(false)}
  }
  if(savedSku)return <div className="products">
    <h1>{savedSku}</h1>
    <div role="status">{note}</div>
    {busy?<p>Đang tải chi tiết…</p>:<section role="alert">
      Không thể tải chi tiết sản phẩm. {error}
      <button onClick={()=>open(savedSku,note)}>Tải lại</button>
      <button onClick={()=>{setSavedSku('');back()}}>Về danh sách</button>
    </section>}
  </div>
  if(mode==='form')return <Editor version={current} next={(versions[0]?.revision??0)+1} units={units} cancel={()=>screen(current?'details':'list')} saved={open}/>
  const details=current?.details as Details
  return <div className="products">
    {mode==='list'?<>
      <header><div><h1>Sản phẩm</h1><small>Quản lý SKU, nhãn và tài liệu nguồn</small></div>
      {edit&&<button disabled={!list||busy} className="primary" onClick={()=>screen('form')}><Plus/>Tạo SKU</button>}</header>
      <section><form className="finder" key={filters} onSubmit={e=>{
        e.preventDefault();const args=new URLSearchParams()
        new FormData(e.currentTarget).forEach((v,k)=>{if(String(v).trim())args.set(k,String(v).trim())})
        filter(args.toString());move([''])
      }}>
        <label>Tìm sản phẩm<input name="q" defaultValue={new URLSearchParams(filters).get('q')||''} placeholder="Tên, thương hiệu, SKU hoặc GTIN"/></label>
        <label>Thị trường<input name="market" defaultValue={new URLSearchParams(filters).get('market')||''} placeholder="VN" maxLength={2} pattern="[A-Z]{2}"/></label>
        <label>Nhãn mới nhất<select name="status" defaultValue={new URLSearchParams(filters).get('status')||''}><option value="">Tất cả trạng thái</option>{Object.entries(states).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></label>
        <button className="primary"><Search/>Tìm</button>
        <button type="button" onClick={e=>{e.currentTarget.form?.reset();filter('');move([''])}}>Đặt lại</button>
      </form>
      {!list&&!error&&<p role="status">Đang tải danh sách…</p>}
      {list&&(!list.items.length?<p className="empty">Không tìm thấy sản phẩm.</p>:<>
        <div className="scroll" tabIndex={0}><table className="sku-list"><thead><tr><th>Sản phẩm / SKU</th><th>GTIN</th><th>Biến thể</th><th>Thị trường</th><th>Phiên bản</th><th>Trạng thái</th></tr></thead>
        <tbody>{list.items.map(p=><tr key={p.product_id}><td><button disabled={busy} className="link" onClick={()=>open(p.product_id)}>{p.name}<ChevronRight/></button><small>{p.product_id}</small></td>
          <td data-label="GTIN">{p.gtin}</td><td data-label="Biến thể">{p.variant}{!p.variant.includes(p.pack)&&<small>{p.pack}</small>}</td><td data-label="Thị trường">{p.market}</td><td data-label="Phiên bản">v{p.revision}</td><td><Tag value={p.status}/></td></tr>)}</tbody></table></div>
        <footer><button disabled={cursors.length===1} onClick={()=>move(cursors.slice(0,-1))}>Trước</button>Trang {cursors.length}<button disabled={!list.next_cursor} onClick={()=>move([...cursors,list.next_cursor!])}>Sau</button></footer>
      </>)}</section>
    </>:<>
      <button className="link back" onClick={back}><ArrowLeft/>Danh sách sản phẩm</button>
      <header><div><h1>{current.name}</h1><small>{current.product_id} · {current.market} · {current.brand}</small></div>
        {edit&&index===active&&<button className="primary" onClick={()=>{notify('');screen('form')}}><PenLine/>Tạo bản sửa</button>}</header>
      {note&&<div role="status">{note}</div>}
      <section><h2><History/> Lịch sử nhãn</h2><div className="versions">{versions.map((v,i)=><button key={v.label_id} aria-pressed={index===i} onClick={()=>{pick(i);notify('')}}>v{v.revision} · {states[v.status]}</button>)}</div>
        <div className="row"><h2>Phiên bản {current.revision}</h2><Tag value={current.status}/></div>
        <dl className="facts">{Object.entries({'GTIN gốc':current.gtin,'GTIN-14':current.gtin14,'Biến thể':current.variant,'Bao gói':current.pack,'Mã nhãn hãng':current.manufacturer_revision,'Lý do sửa':details.reason,'Lý do hủy':current.discard_reason}).map(([k,v])=>v&&<div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        <div className="source"><FileText/><div><b>{current.issuer}</b> · Trang {details.label_evidence?.pdf_page??'—'}<small>{details.label_evidence?.areas}</small>
        {current.source_url.startsWith('https://')?<a target="_blank" rel="noreferrer" href={current.source_url.split('#')[0]+'#page='+details.label_evidence?.pdf_page}>Mở PDF nguồn</a>:current.source_id}</div></div>
      </section>
      <section><h2>Dinh dưỡng · {details.basis?.value} {details.basis?.unit}</h2>
        <div className="scroll"><table><thead><tr><th>Chất</th><th>Giá trị</th><th>Trạng thái</th><th>Nguồn</th></tr></thead><tbody>
          {current.fields.filter(f=>f.kind==='nutrient').map(f=><tr key={f.key}><td>{nutrients[f.key]||f.key}</td><td>{f.amount===null?'—':f.amount+' '+f.unit}</td><td>{checks[f.status]||f.status}</td><td>{f.evidence?.map(e=>e.locator).join(', ')}</td></tr>)}
        </tbody></table></div></section>
      <section><h2>Thành phần và dị nguyên</h2><p>{current.fields.filter(f=>f.kind==='ingredient').map(f=>f.text).join(', ')||'Chưa có thông tin thành phần.'}</p>
      {current.fields.filter(f=>f.kind==='allergen').map(a=><p key={a.key}><b>{food[a.key]||a.key}</b> · {a.text}</p>)}
      {!current.fields.some(f=>f.kind==='allergen')&&<small>Chưa có khai báo dị nguyên.</small>}</section>
      <ReviewPanel key={current.label_id+'-'+publication} v={current} publication={publication} latest={index===active}
        reviewer={!busy&&!error&&roles.includes('catalog_reviewer')} refresh={notice=>open(current.product_id,notice)}/>
      {edit&&current.status==='draft'&&<button className="danger" onClick={()=>dialog.current?.showModal()}><Trash2/>Hủy bản nháp</button>}
      {edit&&current.status==='draft'&&<dialog key={current.label_id} ref={dialog} aria-label="Hủy bản nháp"><form onSubmit={discard}><h2>Hủy bản nháp v{current.revision}?</h2><p>Phiên bản vẫn có trong lịch sử và không thể công bố.</p>
        <label>Lý do hủy<input required name="reason" maxLength={255} pattern=".*\S.*"/></label>
        <div className="row"><button type="button" onClick={()=>dialog.current?.close()}>Quay lại</button><button disabled={busy} className="danger">Xác nhận hủy</button></div></form></dialog>}
    </>}
    {error&&<section role="alert">{error}<button onClick={()=>current?open(current.product_id):retry(reload+1)}>Tải lại</button></section>}
  </div>
}
