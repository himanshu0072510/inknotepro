import { useEffect, useRef, useState } from 'react'
import type { ReadingSettings } from '../types'

interface ThemePickerProps {
  reading: ReadingSettings
  onReading: (patch: Partial<ReadingSettings>) => void
}

export default function ThemePicker({ reading, onReading }: ThemePickerProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  // Accent themes
  const ACCENT_THEMES = [
    { id: 'book-cloth', label: 'Book Cloth', color: '#1e4d3f', bg: '#e7efe9' },
    { id: 'midnight', label: 'Midnight', color: '#1e3a5f', bg: '#e3e8f0' },
    { id: 'burgundy', label: 'Burgundy', color: '#5f1e3a', bg: '#f0e3e7' },
    { id: 'umber', label: 'Umber', color: '#5f3a1e', bg: '#efe8e3' },
    { id: 'forest', label: 'Forest', color: '#1e4d2f', bg: '#e3f0e5' },
    { id: 'slate', label: 'Slate', color: '#3a3f4d', bg: '#e7e8ea' },
    { id: 'terracotta', label: 'Terracotta', color: '#5f2e1e', bg: '#f0e5e3' },
    { id: 'indigo', label: 'Indigo', color: '#2f1e4d', bg: '#e8e3f0' },
  ]

  // Paper textures
  const PAPER_TEXTURES = [
    { id: 'none', label: 'Clean', pattern: 'none' },
    { id: 'laid', label: 'Laid', pattern: 'repeating-linear-gradient(0deg, rgba(0,0,0,0.02) 0 1px, transparent 1px 4px)' },
    { id: 'woven', label: 'Woven', pattern: 'repeating-linear-gradient(0deg, rgba(0,0,0,0.015) 0 1px, transparent 1px 3px), repeating-linear-gradient(90deg, rgba(0,0,0,0.015) 0 1px, transparent 1px 3px)' },
    { id: 'grain', label: 'Grain', pattern: 'url("data:image/svg+xml,%3Csvg viewBox=\'0 0 256 256\' xmlns=\'http://www.w3.org/2000/svg\'%3E%3Cfilter id=\'noise\'%3E%3CfeTurbulence type=\'fractalNoise\' baseFrequency=\'0.9\' numOctaves=\'4\' stitchTiles=\'stitch\'/%3E%3C/filter%3E%3Crect width=\'100%25\' height=\'100%25\' filter=\'url(%23noise)\' opacity=\'0.03\'/%3E%3C/svg%3E")' },
    { id: 'vellum', label: 'Vellum', pattern: 'repeating-linear-gradient(45deg, rgba(0,0,0,0.01) 0 2px, transparent 2px 8px)' },
  ]

  // Density settings
  const DENSITIES = [
    { id: 'compact', label: 'Compact', desc: 'Tight spacing' },
    { id: 'cozy', label: 'Cozy', desc: 'Balanced spacing' },
    { id: 'spacious', label: 'Spacious', desc: 'Generous spacing' },
  ]

  return (
    <div className="theme-picker-wrap" ref={ref}>
      <button
        className={'icon-btn' + (open ? ' active' : '')}
        onClick={() => setOpen(!open)}
        title="Theme & appearance"
        aria-expanded={open}
      >
        <IconPalette />
      </button>
      {open && (
        <div className="popover theme-popover" role="dialog" aria-label="Theme settings">
          <div className="popover-title">Theme &amp; appearance</div>

          {/* App Theme */}
          <div className="theme-section">
            <div className="pop-label">App theme</div>
            <div className="theme-options" role="radiogroup" aria-label="App theme">
              {(['light', 'dark', 'system'] as Array<'light' | 'dark' | 'system'>).map((t) => (
                <button
                  key={t}
                  className={'theme-option' + (reading.theme === t ? ' active' : '')}
                  onClick={() => onReading({ theme: t })}
                  role="radio"
                  aria-checked={reading.theme === t}
                  title={t === 'system' ? 'Follow system setting' : t.charAt(0).toUpperCase() + t.slice(1)}
                >
                  <span className="theme-option-icon" aria-hidden="true">
                    {t === 'light' && <IconSun />}
                    {t === 'dark' && <IconMoon />}
                    {t === 'system' && <IconMonitor />}
                  </span>
                  <span className="theme-option-label">
                    {t === 'system' ? 'System' : t.charAt(0).toUpperCase() + t.slice(1)}
                  </span>
                  {reading.theme === t && <span className="tick">✓</span>}
                </button>
              ))}
            </div>
          </div>

          {/* Accent Color */}
          <div className="theme-section">
            <div className="pop-label">Accent colour</div>
            <div className="theme-swatches" role="radiogroup" aria-label="Accent colour">
              {ACCENT_THEMES.map((theme) => (
                <button
                  key={theme.id}
                  className={'theme-swatch' + (reading.accent === theme.id ? ' active' : '')}
                  onClick={() => onReading({ accent: theme.id })}
                  role="radio"
                  aria-checked={reading.accent === theme.id}
                  style={{ background: theme.color }}
                  title={theme.label}
                  aria-label={theme.label}
                >
                  {reading.accent === theme.id && <span className="tick" style={{ color: theme.bg }} aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          </div>

          {/* Paper Texture */}
          <div className="theme-section">
            <div className="pop-label">Paper texture</div>
            <div className="theme-swatches" role="radiogroup" aria-label="Paper texture">
              {PAPER_TEXTURES.map((texture) => (
                <button
                  key={texture.id}
                  className={'theme-swatch texture-swatch' + (reading.paperTexture === texture.id ? ' active' : '')}
                  onClick={() => onReading({ paperTexture: texture.id })}
                  role="radio"
                  aria-checked={reading.paperTexture === texture.id}
                  style={{ backgroundImage: texture.pattern !== 'none' ? texture.pattern : undefined }}
                  title={texture.label}
                  aria-label={texture.label}
                >
                  {reading.paperTexture === texture.id && <span className="tick" aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          </div>

          {/* Density */}
          <div className="theme-section">
            <div className="pop-label">Density</div>
            <div className="theme-options" role="radiogroup" aria-label="Density">
              {DENSITIES.map((density) => (
                <button
                  key={density.id}
                  className={'theme-option' + (reading.density === density.id ? ' active' : '')}
                  onClick={() => onReading({ density: density.id as 'compact' | 'cozy' | 'spacious' })}
                  role="radio"
                  aria-checked={reading.density === density.id}
                  title={density.desc}
                >
                  <span className="theme-option-label">{density.label}</span>
                  <span className="theme-option-desc">{density.desc}</span>
                  {reading.density === density.id && <span className="tick">✓</span>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* --------------------------------- icons --------------------------------- */

function Svg({ children, size = 20 }: { children: React.ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

function IconPalette() {
  return (
    <Svg>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 10h10M7 14h6M7 18h3" strokeWidth="1.5" />
    </Svg>
  )
}

function IconSun() {
  return (
    <Svg size={16}>
      <circle cx="12" cy="12" r="5" />
      <path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" strokeWidth="1.2" />
    </Svg>
  )
}

function IconMoon() {
  return (
    <Svg size={16}>
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </Svg>
  )
}

function IconMonitor() {
  return (
    <Svg size={16}>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" strokeWidth="1.5" />
    </Svg>
  )
}