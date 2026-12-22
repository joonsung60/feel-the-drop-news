'use client'

import { useEffect, useState } from 'react'

type ContentsProps = { headings: { id: string; title: string }[] }

export function FeatureMobileContents({ headings }: ContentsProps) {
  const activeId = useActiveSection(headings, '(width < 64rem)')
  if (headings.length < 2) return null
  return (
    <details className="mb-6 border-y border-neutral-300 lg:hidden">
      <summary className="cursor-pointer py-3 text-sm font-bold">목차</summary>
      <nav aria-label="이 기사의 목차" className="pb-3">
        <ol className="list-decimal pl-6 text-sm marker:text-neutral-500">
          {headings.map(({ id, title }) => (
            <li key={id}><a aria-current={id === activeId ? 'location' : undefined} className="block py-2 leading-relaxed break-keep aria-[current=location]:font-bold" href={`#${id}`}>{title}</a></li>
          ))}
        </ol>
      </nav>
    </details>
  )
}

function useActiveSection(headings: ContentsProps['headings'], viewport: string) {
  const [activeId, setActiveId] = useState<string | null>(null)
  useEffect(() => {
    if (headings.length < 2) return
    const media = window.matchMedia(viewport)
    const sections = headings.map(({ id }) => document.getElementById(id)).filter(node => node !== null)
    let frame = 0
    function update() {
      frame = 0
      let current: string | null = null
      for (const section of sections) {
        if (section.getBoundingClientRect().top > parseFloat(getComputedStyle(section).scrollMarginTop) + 2) break
        current = section.id
      }
      setActiveId(current)
    }
    function schedule() {
      if (media.matches && !frame) frame = requestAnimationFrame(update)
    }
    schedule()
    const observer = new ResizeObserver(schedule)
    observer.observe(document.body)
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [headings, viewport])
  return activeId
}

export function FeatureContents({ headings }: ContentsProps) {
  const activeId = useActiveSection(headings, '(width >= 64rem)')
  return (
    <nav aria-label="이 기사의 목차" className="hidden border-t-2 border-black pt-4 lg:block">
      <h2 className="mb-3 text-lg font-bold tracking-tight">목차</h2>
      <ol>
        {headings.map(({ id, title }, index) => (
          <li key={id}>
            <a href={`#${id}`} aria-current={id === activeId ? 'location' : undefined}
              className="flex items-baseline gap-3 border-l-2 border-transparent px-3 py-2 text-sm leading-relaxed break-keep text-neutral-600 hover:underline underline-offset-4 aria-[current=location]:border-black aria-[current=location]:bg-neutral-100 aria-[current=location]:font-bold aria-[current=location]:text-black">
              <span aria-hidden="true" className="font-mono text-xs">{String(index + 1).padStart(2, '0')}</span>
              {title}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}
