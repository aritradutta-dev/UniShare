import { useState } from 'react'

export const SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)'

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']

export function RollingNumber({ value }: { value: string }) {
  const chars = value.split('')
  return (
    <span className="rolling-number">
      <span className="sr-only">{value}</span>
      {chars.map((ch, i) => {
        const fromRight = chars.length - 1 - i
        if (ch >= '0' && ch <= '9') {
          const digit = Number(ch)
          return (
            <span key={`d-${fromRight}`} className="rolling-digit-slot" aria-hidden="true">
              <span
                className="rolling-digit-track"
                style={{
                  transform: `translateY(-${digit * 10}%)`,
                  transitionDelay: `${Math.min(fromRight, 5) * 35}ms`,
                }}
              >
                {DIGITS.map((d) => (
                  <span key={d}>{d}</span>
                ))}
              </span>
            </span>
          )
        }
        return (
          <span key={`s-${fromRight}-${ch}`} className="rolling-sep" aria-hidden="true">
            {ch}
          </span>
        )
      })}
    </span>
  )
}

export function StarsButton({
  base = 2050,
  href,
  label = 'UniShare',
  compact = false,
  fullWidth = false,
  primary = false,
  tooltipPlacement = 'top',
}: {
  base?: number
  href?: string
  label?: string
  compact?: boolean
  fullWidth?: boolean
  primary?: boolean
  tooltipPlacement?: 'top' | 'bottom'
}) {
  const [hover, setHover] = useState(false)
  const [starred, setStarred] = useState(false)
  const [burst, setBurst] = useState(0)
  const count = base + (starred ? 1 : 0)

  const isBottom = tooltipPlacement === 'bottom'
  const countStr = count.toLocaleString('en-US')
  const starWord = count === 1 ? 'star' : 'stars'

  const handleClick = () => {
    setStarred((s) => !s)
    setBurst((b) => b + 1)
  }

  const innerContent = (
    <>
      <svg viewBox="0 0 16 16" className="stars-gh" aria-hidden="true">
        <path
          fill="currentColor"
          d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
        />
      </svg>
      <span className="stars-label">{starred ? 'Starred' : 'Star'}</span>
      <span className={`stars-divider${primary ? ' is-primary' : ''}`} aria-hidden="true" />
      <span className="stars-icon-wrap">
        <svg
          key={burst}
          viewBox="0 0 24 24"
          className={`stars-star${burst ? ' star-pop' : ''}${starred ? ' is-starred' : ''}${primary ? ' is-primary' : ''}`}
          aria-hidden="true"
        >
          <path
            d="M12 3.2l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.5l-5.2 2.7 1-5.8L3.6 9.3l5.8-.8z"
            fill={starred ? 'currentColor' : 'none'}
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
        {starred &&
          Array.from({ length: 8 }, (_, i) => (
            <span
              key={`${burst}-${i}`}
              className="star-spark"
              style={{ ['--a' as string]: `${i * 45}deg` }}
              aria-hidden="true"
            />
          ))}
      </span>
      <span className={`stars-count${primary ? ' is-primary' : ''}`}>
        <RollingNumber value={countStr} />
      </span>
    </>
  )

  const wrapClass = [
    'stars-wrap',
    fullWidth || compact ? 'is-full' : !isBottom ? 'is-top-padded' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const triggerClass = [
    primary ? 'bevel-btn-primary' : 'bevel-btn',
    'stars-btn',
    compact ? 'is-compact' : fullWidth ? 'is-full' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const tooltipClass = [
    'stars-tooltip',
    isBottom ? 'is-bottom' : 'is-top',
    compact ? 'is-compact' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={wrapClass}>
      <div
        role="tooltip"
        className={tooltipClass}
        style={{
          opacity: hover ? 1 : 0,
          transform: `translateY(${hover ? 0 : isBottom ? -8 : 10}px) scale(${hover ? 1 : 0.88})`,
          transition: `opacity 200ms ease, transform 460ms ${SPRING}`,
        }}
      >
        <span className="stars-tooltip-inner">
          <RollingNumber value={hover ? countStr : countStr.replace(/[0-9]/g, '0')} />
          <span>{starWord}</span>
        </span>
        <span className={`stars-tooltip-caret ${isBottom ? 'is-bottom' : 'is-top'}`} />
      </div>

      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Star ${label} on GitHub, ${countStr} ${starWord}`}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setHover(true)}
          onBlur={() => setHover(false)}
          onClick={handleClick}
          className={triggerClass}
          style={{ transition: `transform 220ms ${SPRING}, background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease, color 150ms ease` }}
        >
          {innerContent}
        </a>
      ) : (
        <button
          type="button"
          aria-pressed={starred}
          aria-label={`${starred ? 'Unstar' : 'Star'} the repository, ${countStr} ${starWord}`}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setHover(true)}
          onBlur={() => setHover(false)}
          onClick={handleClick}
          className={triggerClass}
          style={{ transition: `transform 220ms ${SPRING}, background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease, color 150ms ease` }}
        >
          {innerContent}
        </button>
      )}
    </div>
  )
}
