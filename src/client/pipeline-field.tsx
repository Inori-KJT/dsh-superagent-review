/** Searchable default pipeline picker and live, read-only verification node inventory. */
import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import type { PipelineNodeOption, PipelineOption } from '../app/api.ts'
import { Button, Icon, InfoTip, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'

const matches = (pipeline: PipelineOption, query: string) => !query
  || pipeline.name.toLocaleLowerCase().includes(query) || pipeline.id.toLocaleLowerCase().includes(query)
const labelOf = (pipeline: PipelineOption, stages: string) => `${pipeline.name}（${pipeline.id}）· ${stages}`

export function PipelineDefaultField({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t, call } = usePanel()
  const inputId = useId()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState<string>()
  const [active, setActive] = useState(0)
  const [pipelines, setPipelines] = useState<PipelineOption[]>()
  const [error, setError] = useState<string>()
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    let live = true
    setError(undefined)
    call('GET pipelines').then(list => { if (live) setPipelines(list) },
      failure => { if (live) setError(errorText(failure)) })
    return () => { live = false }
  }, [call, reloads])
  const current = value.trim()
  const selected = pipelines?.find(pipeline => pipeline.id === current || pipeline.name === current)
  const stageCount = (pipeline: PipelineOption) => t('pipelineStages', { count: pipeline.stageCount })
  const shown = selected ? labelOf(selected, stageCount(selected))
    : current ? (pipelines ? t('pipelineDefaultMissing', { pipeline: current }) : current) : ''
  const query = (typed ?? '').trim().toLocaleLowerCase()
  const rows: { key: string; id: string; label: string }[] = !pipelines ? [] : [
    { key: '', id: '', label: t('pipelineDefaultEmpty') },
    ...(current && !selected ? [{ key: 'missing', id: current, label: t('pipelineDefaultMissing', { pipeline: current }) }] : []),
    ...pipelines.filter(pipeline => matches(pipeline, query))
      .map(pipeline => ({ key: pipeline.id, id: pipeline.id, label: labelOf(pipeline, stageCount(pipeline)) })),
  ]
  const optionId = (index: number) => `${listId}-${index}`
  const openList = () => { setOpen(true); setTyped(undefined); setActive(0) }
  const close = () => { setOpen(false); setTyped(undefined) }
  const choose = (id: string) => { if (id !== current) onChange(id); close() }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && open) { event.preventDefault(); close() }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const next = event.key === 'ArrowDown' ? Math.min(active + 1, rows.length - 1) : Math.max(active - 1, 0)
      setActive(next)
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter' && open) {
      event.preventDefault()
      const row = rows[active]
      if (row) choose(row.id)
    }
  }
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={inputId}>{t('pipelineDefault')}</label><InfoTip text={t('pipelineDefaultHint')} /></span>
    <div className="dt-pipeline-picker" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <div className="dt-pipeline-combo">
        <Input id={inputId} type="text" role="combobox" icon={<Icon name="search" />} value={open ? typed ?? shown : shown}
          placeholder={t('pipelineSearch')} aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={open && rows[active] ? optionId(active) : undefined}
          spellCheck={false} disabled={!pipelines} onFocus={openList}
          onClick={() => { if (!open) openList() }}
          onChange={event => { setTyped(event.target.value); setOpen(true); setActive(0) }} onKeyDown={onKeyDown} />
        <Button variant="outline" size="sm" icon={<Icon name="refresh" />} aria-label={t('pipelineReload')} title={t('pipelineReload')}
          onClick={() => setReloads(count => count + 1)}>{t('pipelineReload')}</Button>
        {open && <div role="listbox" id={listId} className="dt-pipeline-options" aria-label={t('pipelineDefault')}>
          {rows.map((row, index) => <button key={row.key || 'empty'} type="button" role="option" id={optionId(index)}
            aria-selected={row.id === current} data-active={index === active || undefined} className="dt-pipeline-option"
            onMouseEnter={() => setActive(index)} onClick={() => choose(row.id)}>{row.label}</button>)}
        </div>}
      </div>
      {error && <p className="dt-error">{t('pipelineListError', { error })}</p>}
    </div>
  </div>
}

export function PipelineNodesField() {
  const { t, call } = usePanel()
  const [nodes, setNodes] = useState<PipelineNodeOption[]>()
  const [error, setError] = useState<string>()
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    let live = true
    setError(undefined)
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const list = await call('GET pipeline-nodes')
        if (!live) return
        setNodes(list)
        setError(undefined)
      } catch (failure) {
        if (!live) return
        setNodes(undefined)
        setError(errorText(failure))
      }
      timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [call, reloads])
  return <div className="dt-field">
    <div className="dt-field-head"><span>{t('pipelineNodes')}</span><InfoTip text={t('pipelineNodesHint')} />
      <Button variant="outline" size="sm" icon={<Icon name="refresh" />} onClick={() => setReloads(count => count + 1)}>
        {t('pipelineNodesReload')}
      </Button>
    </div>
    {nodes?.length === 0 && <p>{t('pipelineNodesEmpty')}</p>}
    {nodes && <ul className="dt-node-chips" aria-label={t('pipelineNodes')}>{nodes.map(node =>
      <li key={node.id} className="dt-node-chip">{node.name}（{node.id}）{node.ip && ' · ' + node.ip}
        {node.runId !== undefined && ' · ' + (node.runId ? t('pipelineNodeBusy', { run: node.runId }) : t('pipelineNodeIdle'))}
      </li>)}</ul>}
    {error && <p className="dt-error">{t('pipelineNodesListError', { error })}</p>}
  </div>
}
