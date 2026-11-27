import { sourceRepositories, verificationAllowed } from '../verification-repositories.ts'
/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useRef, useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { usePoll, type SettingsView, type SourceView, type StateView } from './api.ts'
import { DisclosureRow, Icon, InfoTip, Input, Pill, SegmentedControl, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { PipelineDefaultField, PipelineNodesField } from './pipeline-field.tsx'
import { usePanel } from './provider.tsx'
import { SourceGroup, TicketLine, groupBySource } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { localized } from './text.ts'
import { ConfirmButton, Hint, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, reload: reloadTickets } = usePoll(() => call('GET tickets', { query: { state: current, limit } }), [current, limit])
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? groupBySource(data.items).map(group => <SourceGroup key={group.key}
      source={group.source} repository={group.repository} count={group.items.length}><ul className="dt-list">{group.items.map(ticket => ticket.stage === 'person'
        ? <TicketLine key={ticket.id} ticket={ticket} question onChanged={reloadTickets} />
        : <TicketLine key={ticket.id} ticket={ticket} />)}</ul></SourceGroup>) : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 20)} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('environmentPick')}</Hint>
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td><button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button></td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
export function ExecutionSettings() {
  const { t } = usePanel()
  const { blocks, environment, sources } = useSettings().settings
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const saved = { ...executor, maxWorkers: String(executor.maxWorkers), reviewApprovers: (executor.reviewApprovers ?? []).join(' '), blockedCommands: executor.blockedCommands.join(' ') }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => ({ ...value, reviewApprovers: !value.reviewApprovers.trim() ? undefined : value.reviewApprovers.split(/[\s,]+/).filter(Boolean), maxWorkers: numberOf(value.maxWorkers), blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean) }))
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  const pipeline = blocks.pipeline.value
  const pipelineSaved = { ...pipeline, waitTimeoutSeconds: String(pipeline.waitTimeoutSeconds) }
  const pipelineDraft = useBlockDraft('pipeline', pipelineSaved, blocks.pipeline.revision,
    value => ({ ...value, waitTimeoutSeconds: numberOf(value.waitTimeoutSeconds) }))
  const pipelineValue = pipelineDraft.value
  const repositories = sourceRepositories(sources.find(source => source.kind === 'github' && source.value.enabled)?.value.config)
  const editPipeline = (next: Partial<typeof pipelineValue>) => pipelineDraft.edit({ ...pipelineValue, ...next })
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Field label={t('executorAgent')} hint={t('executorAgentHint')}>
            <SegmentedControl label={t('executorAgent')} value={value.agent} onChange={agent => edit({ agent })}
              options={[{ value: 'dsh', label: 'DSH' }, { value: 'claude-code', label: 'Claude Code' },
                { value: 'codex', label: 'Codex' }]} />
          </Field>
          {value.agent === 'dsh'
            ? <Section title={t('executorModel')} hint={t('executorModelHint')}><ModelField id="dt-worker-model" value={value.model}
              onChange={model => edit({ model })} /></Section>
            : <Field label={t('executorAgentModel')} hint={t('executorAgentModelHint')}>
              <Input className="dt-mono" value={value.agentModel} placeholder={t('executorAgentModelEmpty')} spellCheck={false}
                maxLength={200} onChange={event => edit({ agentModel: event.target.value })} />
            </Field>}
          <Section title={t('reviewWorkflowModel')} hint={t('reviewWorkflowHint')}>
            <ModelField id="dt-review-model" value={value.reviewer ?? null} onChange={model => edit({ reviewer: model ?? undefined })}/>
            {value.reviewer && <Section title={t('reviewAlternateModel')}><ModelField id="dt-review-alternate" value={value.alternateReviewer ?? null}
              onChange={model=>edit({alternateReviewer:model ?? undefined})}/></Section>}
            <Field label={t('reviewWorkflowApprovers')}><Input value={value.reviewApprovers}
              onChange={event => edit({ reviewApprovers: event.target.value })}/></Field>
          </Section>
          {value.agent !== 'dsh' && <>
            <Field label={t('executorProxy')} hint={t('executorProxyHint')}>
              <SegmentedControl label={t('executorProxy')} value={value.proxy.mode}
                onChange={mode => edit({ proxy: { ...value.proxy, mode } })}
                options={(['inherit', 'direct', 'custom'] as const).map(mode => ({ value: mode, label: t(`executorProxy.${mode}`) }))} />
            </Field>
            {value.proxy.mode === 'custom' && <>
              <Field label={t('executorProxyUrl')} hint={t('executorProxyUrlHint')}>
                <Input type="url" className="dt-mono" value={value.proxy.url} required maxLength={2048}
                  placeholder="http://127.0.0.1:8118" spellCheck={false}
                  onChange={event => edit({ proxy: { ...value.proxy, url: event.target.value } })} />
              </Field>
              <Field label={t('executorNoProxy')} hint={t('executorNoProxyHint')}>
                <Input className="dt-mono" value={value.proxy.noProxy} maxLength={4096} spellCheck={false}
                  placeholder=".example.com,192.168.1.101"
                  onChange={event => edit({ proxy: { ...value.proxy, noProxy: event.target.value } })} />
              </Field>
            </>}
          </>}
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
          <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
            : t('executionDirectoryDefault', { root: environment.root })}>
            <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false} pattern="/.*"
              onChange={event => edit({ directory: event.target.value })} />
          </Field>
          <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
            <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
              placeholder={t('prepareCommandEmpty')} value={value.prepare}
              onChange={event => edit({ prepare: event.target.value })} />
          </Field>
          <EnvironmentVariables groups={environment.variables} sources={sources} onPick={insert} />
          <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
            <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
              onChange={event => edit({ blockedCommands: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <form className="dt-form" onSubmit={event => { void pipelineDraft.submit(event) }}>
      <Fields disabled={pipelineDraft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('pipelineVerification')}<InfoTip text={t('pipelineIntro')} /></h2>
          <Field label={t('pipelineVerifyEnabled')} hint={t('pipelineVerifyEnabledHint')}>
            <Switch checked={pipelineValue.verification} label={t('pipelineVerifyEnabled')}
              onChange={checked => editPipeline({ verification: checked })} />
          </Field>
          {(pipelineValue.verification || pipelineValue.prVerification) && <>
            <PipelineDefaultField value={pipelineValue.defaultPipeline}
              onChange={defaultPipeline => editPipeline({ defaultPipeline })} />
            <PipelineNodesField />
            <fieldset className="dt-field"><legend>{t('pipelineRepositories')}</legend>
              {!repositories.length && <span>{t('pipelineRepositoriesEmpty')}</span>}
              {repositories.map(repo => <label key={repo}><input type="checkbox"
                checked={verificationAllowed(pipelineValue.verificationRepositories, repo)}
                onChange={event => editPipeline({ verificationRepositories: repositories.filter(name => name === repo
                  ? event.target.checked : verificationAllowed(pipelineValue.verificationRepositories, name)) })} /> {repo}</label>)}
            </fieldset>
            <Field label={t('pipelineDefaultStrategy')} hint={t('pipelineDefaultStrategyHint')}>
              <Input className="dt-mono" value={pipelineValue.defaultStrategy} placeholder={t('pipelineDefaultStrategyEmpty')}
                spellCheck={false} maxLength={200}
                onChange={event => editPipeline({ defaultStrategy: event.target.value })} />
            </Field>
          </>}
          <Field label={t('pipelinePrVerification')} hint={t('pipelinePrVerificationHint')}>
            <Switch checked={pipelineValue.prVerification} label={t('pipelinePrVerification')}
              onChange={checked => editPipeline({ prVerification: checked })} />
          </Field>
          <Field label={t('pipelineBaseUrl')} hint={t('pipelineBaseUrlHint')}>
            <Input className="dt-mono" value={pipelineValue.baseUrl} placeholder="http://127.0.0.1:3051" spellCheck={false}
              onChange={event => editPipeline({ baseUrl: event.target.value })} />
          </Field>
          <Field label={t('pipelineBy')} hint={t('pipelineByHint')}>
            <Input className="dt-mono" value={pipelineValue.by} spellCheck={false}
              onChange={event => editPipeline({ by: event.target.value })} />
          </Field>
          <Field label={t('pipelineUsername')} hint={t('pipelineUsernameHint')}>
            <Input className="dt-mono" value={pipelineValue.auth.username} autoComplete="off" spellCheck={false}
              onChange={event => editPipeline({ auth: { ...pipelineValue.auth, username: event.target.value } })} />
          </Field>
          <Field label={t('pipelinePassword')} hint={t('pipelinePasswordHint')}>
            <Input type="password" className="dt-mono" value={pipelineValue.auth.password} autoComplete="new-password" spellCheck={false}
              onChange={event => editPipeline({ auth: { ...pipelineValue.auth, password: event.target.value } })} />
          </Field>
          <Field label={t('pipelineWaitTimeout')} hint={t('pipelineWaitTimeoutHint')}>
            <Input type="number" min={1} max={3600} required value={pipelineValue.waitTimeoutSeconds}
              onChange={event => editPipeline({ waitTimeoutSeconds: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...pipelineDraft} onDiscard={pipelineDraft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pipeline', 'pause']} />
  </div>
}
