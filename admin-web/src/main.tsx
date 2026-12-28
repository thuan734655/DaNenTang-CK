import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowRight, ChevronRight, Leaf, LogOut, Menu, X } from 'lucide-react'
import { ApiError, apiRequest, initSession, login, type AdminMeResponse } from './api'
import { KnowledgeDetailPage } from './KnowledgePage'
import { ReleaseDetailPage } from './ReleasesPage'
import { features } from './routes'
import '@fontsource/be-vietnam-pro/400.css'
import '@fontsource/be-vietnam-pro/600.css'
import '@fontsource/be-vietnam-pro/700.css'
import './style.css'

function Brand() {
  return (
    <div className="brand">
      <Leaf />
      NutriGuard <span>AI</span>
    </div>
  )
}

function App() {
  const [me, setMe] = useState<AdminMeResponse>()
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState('')
  const [path, setPath] = useState(location.hash.slice(1) || '/')
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    if (!menuOpen) return
    const desktop = matchMedia('(min-width: 851px)')
    const close = () => setMenuOpen(false)
    desktop.addEventListener('change', close)
    document.querySelector<HTMLButtonElement>('aside .mobile')?.focus()
    return () => {
      desktop.removeEventListener('change', close)
      document.querySelector<HTMLButtonElement>('.top .mobile')?.focus()
    }
  }, [menuOpen])

  function clearSession(msg: string) {
    setMe(undefined)
    setMessage(msg)
    setMenuOpen(false)
  }

  useEffect(() => {
    const onEnded = () => clearSession('Phiên đã hết hạn. Vui lòng đăng nhập lại.')
    const onHash = () => {
      setPath(location.hash.slice(1) || '/')
      setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('hashchange', onHash)
    window.addEventListener('session-ended', onEnded)
    window.addEventListener('keydown', onKey)

    const isCallback = location.pathname === '/auth/callback'
    initSession()
      .then((user) => {
        setMe(user)
        setMessage('')
      })
      .catch((err) => {
        const apiErr = err as ApiError
        clearSession(!isCallback && apiErr instanceof ApiError && apiErr.status === 401 ? '' : apiErr.message)
      })
      .finally(() => setLoading(false))

    return () => {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('session-ended', onEnded)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => {
    if (!me) return
    const msLeft = Date.parse(me.session_expires_at) - Date.now()
    if (msLeft <= 0) {
      clearSession('Phiên đã hết hạn. Vui lòng đăng nhập lại.')
      return
    }
    const timer = setTimeout(
      () => clearSession('Phiên đã hết hạn. Vui lòng đăng nhập lại.'),
      msLeft,
    )
    return () => clearTimeout(timer)
  }, [me])

  if (loading) {
    return (
      <div role="status" className="gate">
        Đang kiểm tra phiên…
      </div>
    )
  }

  if (!me) {
    return (
      <div className="gate">
        <div className="welcome">
          <div className="identity">
            <Brand />
            <p>Quản lý dữ liệu<br />dinh dưỡng<br /><em>và tri thức.</em></p>
            <svg aria-hidden="true" viewBox="0 0 500 240" preserveAspectRatio="none">
              {Array.from({ length: 31 }, (_, i) => (
                <path key={i} d={`M-10 ${80 + i * 6} C180 ${355 - i * 5} 310 ${-110 + i * 10} 510 ${50 + i * 7}`} />
              ))}
            </svg>
          </div>
          <section>
            <h1>Cổng quản trị</h1>
            <p>Đăng nhập bằng tài khoản nhân viên để tiếp tục.</p>
            {message && <p role="alert">{message}</p>}
            <button
              type="button"
              className="primary"
              onClick={() => void login(false).catch((err) => setMessage((err as Error).message))}
            >
              Đăng nhập với Keycloak <ArrowRight />
            </button>
          </section>
        </div>
      </div>
    )
  }

  const allowed = features.filter(
    (f) => !f.roles || f.roles.some((r) => me.roles.includes(r)),
  )
  const itemId = /^\/knowledge\/([1-9]\d*)$/.exec(path)?.[1]
  const releaseId = /^\/releases\/([1-9]\d*)$/.exec(path)?.[1]
  const current = allowed.find((f) => f.path === (releaseId ? '/releases' : itemId ? '/knowledge' : path))

  async function handleLogout() {
    try {
      await apiRequest('/auth/logout', { method: 'POST', body: {} })
      location.hash = '/'
      clearSession('Bạn đã đăng xuất khỏi Web Admin.')
    } catch (err) {
      setMessage((err as Error).message)
    }
  }

  return (
    <div className="shell">
      <a
        className="skip" tabIndex={menuOpen ? -1 : 0}
        href="#content"
        onClick={(e) => {
          e.preventDefault()
          document.getElementById('content')?.focus()
        }}
      >
        Đến nội dung
      </a>
      {menuOpen && (
        <button
          type="button"
          className="shade" tabIndex={-1}
          aria-label="Đóng điều hướng"
          onClick={() => setMenuOpen(false)}
        />
      )}
      <aside className={menuOpen ? 'open' : ''}>
        <Brand />
        <button
          type="button"
          className="mobile"
          aria-label="Đóng menu"
          onClick={() => setMenuOpen(false)}
        >
          <X />
        </button>
        <h3>Quản trị</h3>
        <nav aria-label="Điều hướng chính">
          {allowed.map(({ path: p, label, icon: Icon }) => (
            <a
              key={p}
              href={`#${p}`}
              aria-current={p === current?.path ? 'page' : undefined}
              onClick={() => setMenuOpen(false)}
            >
              <Icon />
              {label}
            </a>
          ))}
        </nav>
        <button type="button" className="out" onClick={() => void handleLogout()}>
          <LogOut />
          Đăng xuất
        </button>
      </aside>
      <div className="workspace" inert={menuOpen}>
        <div className="top">
          <button
            type="button"
            className="mobile"
            aria-label="Mở menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <Menu />
          </button>
          <span>Quản trị hệ thống</span>
          {current && <strong className="location"><ChevronRight aria-hidden="true" />{current.label}</strong>}
          <div className="user">
            <b>{me.username[0]?.toUpperCase() ?? 'A'}</b>
            <div>
              {me.username}
              <small>{me.roles.join(', ')}</small>
            </div>
          </div>
        </div>
        <main id="content" tabIndex={-1}>
          {message && (
            <p role="alert" className="banner error">
              {message}
            </p>
          )}
          {current && releaseId ? (
            <ReleaseDetailPage key={releaseId} id={releaseId} />
          ) : current && itemId ? (
            <KnowledgeDetailPage key={itemId} me={me} itemId={itemId} />
          ) : current ? (
            <current.Page me={me} />
          ) : (
            <section className="card" role="alert">
              <h2>Không thể mở trang</h2>
              <p>Bạn không có quyền truy cập hoặc đường dẫn không tồn tại.</p>
              <a href="#/">Về tổng quan</a>
            </section>
          )}
        </main>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
