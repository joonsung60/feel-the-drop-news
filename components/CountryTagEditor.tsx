import { useState } from 'react'
import { articleCountries, countryName, searchCountries } from '@/lib/countries'

export function CountryTagEditor({ tags, onChange }: { tags: string[]; onChange: (tags: string[]) => void }) {
  const [query, setQuery] = useState('')
  const selected = articleCountries(tags)
  const matches = searchCountries(query, selected)
  const full = tags.length >= 20

  function add(code: string) {
    if (full || selected.includes(code)) return
    onChange([...tags, 'country-' + code])
    setQuery('')
  }

  return (
    <fieldset className="space-y-2 text-sm">
      <legend className="font-semibold">국가 태그</legend>
      <div className="flex flex-wrap gap-2">
        {!selected.length && <span className="text-gray-500">지정된 국가 없음</span>}
        {selected.map(code => (
          <button key={code} type="button" aria-label={countryName(code) + ' 삭제'}
            className="rounded-full bg-blue-50 px-3 py-1.5 text-blue-800 hover:bg-blue-100"
            onClick={() => onChange(tags.filter(tag => tag !== 'country-' + code))}>
            {countryName(code)} <span aria-hidden="true">×</span>
          </button>
        ))}
      </div>
      <input type="search" aria-label="국가 검색" placeholder="국가명 또는 국가 코드 검색"
        className="w-full rounded border p-2" value={query} disabled={full}
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter' && matches.length === 1) {
            event.preventDefault()
            add(matches[0])
          }
        }} />
      {full ? <p>태그는 전체 20개까지 지정할 수 있습니다.</p> : query.trim() && (
        <div className="max-h-44 overflow-y-auto rounded border">
          {!matches.length && <p className="p-2 text-gray-500">추가할 국가가 없습니다.</p>}
          {matches.map(code => (
            <button key={code} type="button" className="block w-full p-2 text-left hover:bg-gray-100"
              onClick={() => add(code)}>
              {countryName(code)} <span className="text-gray-500">{code.toUpperCase()}</span>
            </button>
          ))}
        </div>
      )}
    </fieldset>
  )
}
