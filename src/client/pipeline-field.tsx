/** Searchable worktable pipeline pickers for the Execution settings: one input whose own dropdown its text filters.
 *  The default-pipeline field chooses one entry (closing on pick); the nodes field toggles many entries and keeps
 *  the dropdown open, rendering the selection as removable chips. */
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

const matchesNode = (node: PipelineNodeOption, query: string) => !query
  || node.name.toLocaleLowerCase().includes(query) || node.id.toLocaleLowerCase().includes(query)
  || (node.ip ?? '').toLocaleLowerCase().includes(query)
const nodeLabelOf = (node: PipelineNodeOption) => node.ip ? `${node.name}（${node.id}）· ${node.ip}` : `${node.name}（${node.id}）`

export function PipelineNodesField({ value, onChange }: { value: string[]; onChange: (next: string[]) => void }) {
  const { t, call } = usePanel()
  const inputId = useId()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState<string>()
  const [active, setActive] = useState(0)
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
        if (!list.some(node => node.runId !== undefined)) return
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
  const current = value.map(id => id.trim()).filter(Boolean)
  const nodeLabel = (node: PipelineNodeOption) => {
    const label = nodeLabelOf(node)
    if (node.runId === undefined) return label
    return label + ' · ' + (node.runId === null ? t('pipelineNodeIdle') : t('pipelineNodeBusy', { run: node.runId }))
  }
  const known = new Set(nodes?.map(node => node.id) ?? [])
  const labelOfId = (id: string) => {
    const node = nodes?.find(candidate => candidate.id === id)
    return node ? nodeLabel(node) : nodes ? t('pipelineNodeMissing', { node: id }) : id
  }
  const shown = current.length ? current.map(labelOfId).join('、') : ''
  const query = (typed ?? '').trim().toLocaleLowerCase()
  const rows: { key: string; id: string; label: string; selected: boolean }[] = !nodes ? [] : [
    ...current.filter(id => !known.has(id))
      .map(id => ({ key: `missing:${id}`, id, label: t('pipelineNodeMissing', { node: id }), selected: true })),
    ...nodes.filter(node => matchesNode(node, query))
      .map(node => ({ key: node.id, id: node.id, label: nodeLabel(node), selected: current.includes(node.id) })),
  ]
  const optionId = (index: number) => `${listId}-${index}`
  const openList = () => { setOpen(true); setTyped(undefined); setActive(0) }
  const close = () => { setOpen(false); setTyped(undefined) }
  const toggle = (id: string) => {
    const next = current.includes(id) ? current.filter(entry => entry !== id) : [...current, id]
    onChange(next)
  }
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
      if (row) toggle(row.id)
    }
  }
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={inputId}>{t('pipelineNodes')}</label><InfoTip text={t('pipelineNodesHint')} /></span>
    <div className="dt-pipeline-picker" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <div className="dt-pipeline-combo">
        <Input id={inputId} type="text" role="combobox" icon={<Icon name="search" />} value={open ? typed ?? shown : shown}
          placeholder={t('pipelineNodesEmpty')} aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={open && rows[active] ? optionId(active) : undefined}
          spellCheck={false} disabled={!nodes} onFocus={openList}
          onClick={() => { if (!open) openList() }}
          onChange={event => { setTyped(event.target.value); setOpen(true); setActive(0) }} onKeyDown={onKeyDown} />
        <Button variant="outline" size="sm" icon={<Icon name="refresh" />} aria-label={t('pipelineNodesReload')} title={t('pipelineNodesReload')}
          onClick={() => setReloads(count => count + 1)}>{t('pipelineNodesReload')}</Button>
        {open && <div role="listbox" id={listId} className="dt-pipeline-options" aria-label={t('pipelineNodes')} aria-multiselectable>
          {rows.map((row, index) => <button key={row.key} type="button" role="option" id={optionId(index)}
            aria-selected={row.selected} data-active={index === active || undefined} className="dt-pipeline-option"
            onMouseEnter={() => setActive(index)} onClick={() => toggle(row.id)}>
            <span className="dt-pipeline-check" aria-hidden>{row.selected ? '✓' : ''}</span>{row.label}
          </button>)}
        </div>}
      </div>
      {current.length > 0 && <div className="dt-node-chips">
        {current.map(id => <span key={id} className="dt-node-chip">
          {labelOfId(id)}
          <button type="button" aria-label={t('pipelineNodeRemove', { node: id })} title={t('pipelineNodeRemove', { node: id })}
            onClick={() => toggle(id)}>✕</button>
        </span>)}
      </div>}
      {error && <p className="dt-error">{t('pipelineNodesListError', { error })}</p>}
    </div>
  </div>
}
