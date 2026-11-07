/** Searchable worktable pipeline picker for the Execution settings. */
import { useEffect, useId, useState } from 'react'
import type { PipelineOption } from '../app/api.ts'
import { Button, Icon, InfoTip, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'

const matches = (pipeline: PipelineOption, query: string) => !query
  || pipeline.name.toLocaleLowerCase().includes(query) || pipeline.id.toLocaleLowerCase().includes(query)
const labelOf = (pipeline: PipelineOption, stages: string) => `${pipeline.name}（${pipeline.id}）· ${stages}`

export function PipelineDefaultField({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t, call } = usePanel()
  const selectId = useId()
  const [query, setQuery] = useState('')
  const [pipelines, setPipelines] = useState<PipelineOption[]>()
  const [error, setError] = useState<string>()
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    let active = true
    setError(undefined)
    call('GET pipelines').then(list => { if (active) setPipelines(list) },
      failure => { if (active) setError(errorText(failure)) })
    return () => { active = false }
  }, [call, reloads])
  const current = value.trim()
  const selected = pipelines?.find(pipeline => pipeline.id === current || pipeline.name === current)
  const needle = query.trim().toLocaleLowerCase()
  const found = pipelines?.filter(pipeline => matches(pipeline, needle)) ?? []
  const options = selected && !found.some(pipeline => pipeline.id === selected.id) ? [selected, ...found] : found
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={selectId}>{t('pipelineDefault')}</label><InfoTip text={t('pipelineDefaultHint')} /></span>
    <div className="dt-pipeline-picker">
      <Input type="search" icon={<Icon name="search" />} value={query} placeholder={t('pipelineSearch')} aria-label={t('pipelineSearch')}
        spellCheck={false} disabled={!pipelines} onChange={event => setQuery(event.target.value)} />
      <div className="dt-pipeline-select-row">
        <select id={selectId} className="dt-select" value={selected?.id ?? value} disabled={!pipelines}
          aria-label={t('pipelineDefault')} onChange={event => onChange(event.target.value)}>
          <option value="">{t('pipelineDefaultEmpty')}</option>
          {current && !selected && <option value={current}>{t('pipelineDefaultMissing', { pipeline: current })}</option>}
          {options.map(pipeline => <option key={pipeline.id} value={pipeline.id}>{labelOf(pipeline,
            t('pipelineStages', { count: pipeline.stageCount }))}</option>)}
        </select>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" />} aria-label={t('pipelineReload')} title={t('pipelineReload')}
          onClick={() => setReloads(count => count + 1)}>{t('pipelineReload')}</Button>
      </div>
      {error && <p className="dt-error">{t('pipelineListError', { error })}</p>}
    </div>
  </div>
}
