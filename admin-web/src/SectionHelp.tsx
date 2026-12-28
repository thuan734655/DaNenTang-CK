import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Info, X } from 'lucide-react'

interface ExplainContextValue {
  open: boolean
  toggle: () => void
  close: () => void
  title: string
  summary: string
  bullets?: string[]
}

const ExplainContext = createContext<ExplainContextValue | null>(null)

interface ExplainableSectionProps {
  title: string
  summary: string
  bullets?: string[]
  side?: 'right' | 'left'
  className?: string
  ariaLabel?: string
  children: ReactNode
}

export function ExplainableSection({
  title,
  summary,
  bullets,
  className = 'card',
  ariaLabel,
  children,
}: ExplainableSectionProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const close = () => setOpen(false)
  const toggle = () => setOpen(v => !v)

  return (
    <ExplainContext.Provider value={{ open, toggle, close, title, summary, bullets }}>
      <section
        ref={ref}
        className={`${className} kb-explainable${open ? ' is-open' : ''}`}
        aria-label={ariaLabel}
      >
        {children}
      </section>
    </ExplainContext.Provider>
  )
}

export function SectionHelpHint() {
  const ctx = useContext(ExplainContext)
  if (!ctx) return null
  return (
    <span className="kb-help-anchor" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={`kb-help-btn${ctx.open ? ' is-active' : ''}`}
        aria-label={`Giải thích: ${ctx.title}`}
        aria-expanded={ctx.open}
        title="Bấm để xem giải thích"
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          ctx.toggle()
        }}
      >
        <Info size={15} aria-hidden="true" />
      </button>
      {ctx.open && (
        <div
          className="kb-side-tip"
          role="note"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          <div className="kb-side-tip-head">
            <Info size={16} aria-hidden="true" />
            <strong>{ctx.title}</strong>
            <button
              type="button"
              className="kb-side-tip-close"
              aria-label="Đóng giải thích"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                ctx.close()
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <p>{ctx.summary}</p>
          {ctx.bullets && ctx.bullets.length > 0 && (
            <ul>
              {ctx.bullets.map((bullet, idx) => (
                <li key={idx}>{bullet}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </span>
  )
}
