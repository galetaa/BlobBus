import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'
import { call, date, useRead, type Session } from './api'
import { Copy, ErrorBox, Field, Heading, Loading, SnapshotStatus } from './shared'
import { formatInteger } from './method-metrics'
import { useNetworkCommand } from './benchmark-network-command'
import { CommandRecovery } from './command-recovery'
import {
  freshNetworkReview,
  networkCapabilities,
  networkPreflight,
  networkReason,
  networkResume,
  networkRun,
  networkRuns,
  networkSelection,
  networkStart,
  networkStop,
  type NetworkCapability,
  type NetworkReview,
  type NetworkRun,
  type NetworkSelection,
  type NetworkSource,
} from './benchmark-network-api'

export type BenchmarkMode = 'SIMULATION' | NetworkSource
const sourceName = { LOCAL_EL_CL: 'Локальная сеть EL/CL', TESTNET: 'Testnet' }
const lifecycle = {
  PREPARING: 'Подготовка', RUNNING: 'Выполняется', STOPPING: 'Остановка и сверка',
  COMPLETED: 'Завершён', STOPPED: 'Остановлен', FAILED: 'Ошибка выполнения',
}
const completeness = {
  COMPLETE: 'Учёт завершён', CENSORED: 'Наблюдение ограничено', UNRESOLVED: 'Есть незавершённые исходы',
}
const phase = { ADMITTING: 'Приём подписанного входа', RECONCILING: 'Сверка публикаций', FINISHED: 'Наблюдение завершено' }
const receiptState = { PROVISIONAL: 'Ожидает финальности', FINALIZED: 'Финализирована', ORPHANED: 'Вне канонической цепочки' }
function canOperate(s: Session) {
  return ['owner', 'operator'].includes(s.role) &&
    ['benchmarks:read', 'config:read', 'scheduler:operate'].every((scope) => s.scopes.includes(scope))
}

export function BenchmarkModes({ mode, choose }: { mode: BenchmarkMode; choose: (mode: BenchmarkMode) => void }) {
  return <nav className="benchmark-modes" aria-label="Источник исследовательских данных">
    {([
      ['SIMULATION', 'Симуляция', 'B0–B7 · одинаковый вход'],
      ['LOCAL_EL_CL', 'Локальная EL/CL', 'B7 · реальные транзакции'],
      ['TESTNET', 'Testnet', 'B7 · реальные транзакции'],
    ] as const).map(([value, label, description]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => choose(value)}><strong>{label}</strong><span>{description}</span></button>)}
  </nav>
}

export function NetworkBenchmarks({ s, source }: { s: Session; source: NetworkSource }) {
  const capabilities = useRead(() => call('benchmark-network/capabilities', networkCapabilities), s.userId + '/' + s.authRevision)
  return <div className="network-workbench">
    <section className="network-intro">
      <div><p className="method-eyebrow">Наблюдение сети · {source}</p><h2>{sourceName[source]}</h2><p>Подписанный вход проходит через выделенный publisher с политикой B7. Расход читается из квитанций транзакций, данные и финальность проверяются независимым reader.</p></div>
      <span className="method-chip">OBSERVED_NETWORK</span>
    </section>
    <p className="network-scope-note">Сетевой режим измеряет действующую политику BlobBus. Сравнение B0–B7 на одном входе доступно во вкладке «Симуляция». Применение бизнес-проекции сетевой runner не наблюдает.</p>
    <ErrorBox message={capabilities.error} />
    {!capabilities.data && !capabilities.error && <Loading />}
    {capabilities.error && <button onClick={capabilities.refresh}>Повторить чтение сетевых возможностей</button>}
    <SnapshotStatus lastSuccessAt={capabilities.lastSuccessAt} stale={capabilities.stale} />
    {capabilities.data && (canOperate(s)
      ? <NetworkForm key={source} s={s} source={source} capabilities={capabilities.data.items.filter((item) => item.source === source)} />
      : <section className="network-notice"><h3>Сетевой запуск требует доступа оператора</h3><p>Нужны роль владельца или оператора и права чтения политики и управления выделенным publisher. Доступные симуляции и сохранённые сетевые результаты можно изучать без запуска транзакций.</p>{capabilities.data.items.filter((item) => item.source === source).map((item, index) => <Reasons key={item.configId ?? index} codes={item.reasonCodes} />)}</section>)}
    <NetworkRunList s={s} source={source} />
  </div>
}

function Reasons({ codes }: { codes: string[] }) {
  return codes.length ? <ul className="network-reasons">{codes.map((code) => <li key={code}>{networkReason(code)}</li>)}</ul> : null
}

function NetworkForm({ s, source, capabilities }: { s: Session; source: NetworkSource; capabilities: NetworkCapability[] }) {
  const router = useRouter()
  const initial = capabilities.find((item) => item.state === 'CONFIGURED') ?? capabilities[0]
  const [values, setValues] = useState<NetworkSelection>({
    configId: initial?.configId ?? '', workloadId: initial?.workloads[0]?.workloadId ?? '',
    source, preset: 'blobbus_v1', budgetLimitWei: initial?.maxBudgetWei ?? '0', allowSpend: false,
  })
  const [reason, setReason] = useState('Исследование B7 в выделенном сетевом стенде')
  const [review, setReview] = useState<NetworkReview | null>(null)
  const [checking, setChecking] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const inFlight = useRef(false)
  const start = useNetworkCommand(s, 'start/' + source, 'benchmark-network/runs', networkStart.refine((body) => body.selection.source === source))
  const selected = capabilities.find((item) => item.configId === values.configId)
  useEffect(() => {
    if (!start.pending) return
    setValues(start.pending.body.selection)
    setReason(start.pending.body.reason)
  }, [start.pending])
  useEffect(() => {
    if (start.error && !start.pending) setReview(null)
  }, [start.error, start.pending])
  useEffect(() => {
    if (!review) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [review?.reviewId])
  const available = selected?.state === 'CONFIGURED' && selected.allowSpend
  const parsed = networkSelection.safeParse(values)
  const validBudget = /^(0|[1-9][0-9]{0,77})$/.test(values.budgetLimitWei) &&
    BigInt(values.budgetLimitWei) > 0n && selected?.maxBudgetWei !== null && selected?.maxBudgetWei !== undefined &&
    BigInt(values.budgetLimitWei) <= BigInt(selected.maxBudgetWei)
  const valid = !!available && parsed.success && validBudget && values.allowSpend && reason.trim().length > 0
  const fresh = freshNetworkReview(values, review, now)
  const locked = checking || !start.ready || start.busy || !!start.pending

  function changed() {
    if (review) setNotice('Параметры изменились. Проверьте сетевой стенд снова.')
    setReview(null)
    setError('')
  }
  function edit<K extends keyof NetworkSelection>(key: K, value: NetworkSelection[K]) {
    changed()
    setValues((old) => ({ ...old, [key]: value }))
  }
  async function preflight() {
    if (!valid || locked || inFlight.current) return
    inFlight.current = true
    setChecking(true)
    setReview(null)
    setError('')
    setNotice('')
    try {
      const result = await call('benchmark-network/preflight', networkPreflight, 'POST', networkSelection.parse(values), { 'x-csrf-token': s.csrfToken })
      setReview(result)
      setNow(Date.now())
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось проверить сетевой стенд.') }
    finally { inFlight.current = false; setChecking(false) }
  }
  const candidates = capabilities.filter((item) => item.configId)
  return <section className="network-launch" aria-labelledby="network-launch-title">
    <div className="method-section-top"><div><p className="method-eyebrow">Управляемый запуск</p><h2 id="network-launch-title">Сначала проверить стенд и предел расходов</h2></div><span className="method-chip">B7 · blobbus_v1</span></div>
    {!available && <div className="network-notice"><h3>{candidates.length ? 'Этот стенд пока недоступен для запуска' : 'Сетевой стенд ещё не настроен'}</h3><p>Владелец установки подключает выделенный publisher, независимый reader, EL/CL и закреплённый подписанный набор событий. Здесь появится проверяемая конфигурация запуска.</p><Reasons codes={selected?.reasonCodes.length ? selected.reasonCodes : capabilities.flatMap((item) => item.reasonCodes)} />{selected && !selected.allowSpend && <p>Использование средств отправителя не разрешено конфигурацией.</p>}</div>}
    {(candidates.length > 0 || start.pending) && <form onSubmit={(event) => { event.preventDefault(); void preflight() }}>
      <fieldset disabled={locked}>
        <div className="network-fields">
          <Field title="Сетевой стенд"><select value={values.configId} onChange={(event) => {
            const next = capabilities.find((item) => item.configId === event.target.value)
            changed()
            setValues({ ...values, configId: event.target.value, workloadId: next?.workloads[0]?.workloadId ?? '', budgetLimitWei: next?.maxBudgetWei ?? '0', allowSpend: false })
          }}>{candidates.map((item) => <option key={item.configId} value={item.configId!}>{item.label}{item.state === 'DISABLED' ? ' · отключён' : ''}</option>)}</select></Field>
          <Field title="Подписанный вход"><select value={values.workloadId} onChange={(event) => edit('workloadId', event.target.value)}>{selected?.workloads.map((item) => <option key={item.workloadId} value={item.workloadId}>{item.label}</option>)}</select></Field>
          <Field title="Предельный расход прогона, wei" error={values.budgetLimitWei && !validBudget ? 'Нужен положительный целый бюджет в пределах серверного лимита.' : undefined}><input inputMode="numeric" pattern="(0|[1-9][0-9]*)" maxLength={78} value={values.budgetLimitWei} onChange={(event) => edit('budgetLimitWei', event.target.value)} /></Field>
          <Field title="Цель сетевого прогона"><input value={reason} required maxLength={500} onChange={(event) => { changed(); setReason(event.target.value) }} /></Field>
        </div>
        <p className="network-budget-limit">Предел, разрешённый сервером: <strong>{selected?.maxBudgetWei === null || selected?.maxBudgetWei === undefined ? 'не задан' : formatInteger(selected.maxBudgetWei) + ' wei'}</strong>. Проверка дополнительно сверит жёсткий лимит publisher и доступный остаток.</p>
        <label className="network-consent"><input type="checkbox" checked={values.allowSpend} disabled={!selected?.allowSpend} onChange={(event) => edit('allowSpend', event.target.checked)} /><span>{source === 'TESTNET' ? 'Разрешаю публикацию реальных транзакций и расход средств выделенного testnet-отправителя в указанном пределе.' : 'Разрешаю публикацию транзакций и использование бюджета выделенного отправителя в локальной сети.'}</span></label>
      </fieldset>
      <div className="network-form-actions"><button type="submit" disabled={!valid || locked}>{checking ? 'Проверяем EL/CL и publisher…' : 'Проверить сетевой стенд'}</button><span>Проверка читает состояние сети и не публикует события.</span></div>
    </form>}
    {notice && <p className="network-inline-status" role="status">{notice}</p>}
    <ErrorBox message={error} />
    {review && <PreflightResult review={review} fresh={fresh} />}
    <ErrorBox message={start.error} />
    <CommandRecovery command={start} label="запуск сетевого прогона" listHref={'/benchmarks?source=' + source} />
    {start.pending && <div className="network-notice"><h3>Нужно уточнить исход прежней команды</h3><p>Будет повторён тот же запрос запуска с прежним ключом. {sourceName[start.pending.body.selection.source]}: стенд {start.pending.body.selection.configId}, вход {start.pending.body.selection.workloadId}, предел {formatInteger(start.pending.body.selection.budgetLimitWei)} wei.</p></div>}
    {(review || start.pending) && <button className="primary" type="button" disabled={!start.ready || start.busy || (!start.pending && (!fresh || !valid))} onClick={() => {
      if (!start.pending && (!valid || !freshNetworkReview(values, review, Date.now()))) { setNow(Date.now()); return }
      const body = start.pending?.body ?? (review ? { selection: values, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason } : null)
      if (body) void start.send(body, (run) => { void router.push('/benchmarks/network/' + run.runId) })
    }}>{start.busy ? 'Уточняем исход запуска…' : start.pending ? 'Повторить исходный запрос запуска' : 'Запустить сетевой прогон B7'}</button>}
  </section>
}

function PreflightResult({ review, fresh }: { review: NetworkReview; fresh: boolean }) {
  return <section className={'network-preflight ' + (review.startAllowed && fresh ? 'allowed' : '')} aria-label="Результат проверки сетевого стенда">
    <h3>{!review.startAllowed ? 'Сетевой запуск пока невозможен' : fresh ? 'Сетевой стенд проверен' : 'Проверка истекла — выполните её снова'}</h3>
    <Reasons codes={review.reasonCodes} />
    <p>Проверено {date(review.observedAt)} · действует до {date(review.expiresAt)}. Источник: live preflight, без публикации.</p>
    <dl className="network-facts">
      <dt>Подписанных событий</dt><dd>{formatInteger(review.expectedEvents)}</dd>
      <dt>Верхняя оценка расхода</dt><dd>{review.upperEstimateWei === null ? 'Недоступна' : formatInteger(review.upperEstimateWei) + ' wei'}</dd>
      <dt>Обеспечиваемый publisher предел</dt><dd>{review.enforceableCeilingWei === null ? 'Не подтверждён' : formatInteger(review.enforceableCeilingWei) + ' wei'}</dd>
      <dt>Допустимые транспорты</dt><dd>{review.possibleTransports.join(' / ') || 'Нет подтверждённых'}</dd>
      <dt>Цепочка и форк</dt><dd>{review.chainId ?? 'Не подтверждена'} · {review.activeFork ?? 'Не подтверждён'}</dd>
    </dl>
    <details><summary>Идентификаторы проверки и входа</summary><dl className="network-facts"><dt>SHA-256 проверки</dt><dd><Copy value={review.reviewSha256} /></dd>{review.workloadSha256 && <><dt>SHA-256 входа</dt><dd><Copy value={review.workloadSha256} /></dd></>}{review.registry && <><dt>Registry</dt><dd><Copy value={review.registry} /></dd></>}{review.policyDigest && <><dt>Политика</dt><dd><Copy value={review.policyDigest} /></dd></>}</dl></details>
  </section>
}

function NetworkRunList({ s, source }: { s: Session; source: NetworkSource }) {
  const read = useRead(() => call('benchmark-network/runs', networkRuns), s.userId + '/' + s.authRevision + '/' + source)
  const runs = read.data?.items.filter((item) => item.source === source)
  return <section className="network-history" aria-labelledby="network-history-title">
    <div className="method-section-top"><h2 id="network-history-title">Сохранённые сетевые наблюдения</h2><button className="quiet" onClick={read.refreshMetadata}>Обновить сетевые прогоны</button></div>
    <SnapshotStatus lastSuccessAt={read.lastSuccessAt} stale={read.stale} />
    <ErrorBox message={read.error} />
    {!read.data && !read.error && <Loading />}
    {runs && !runs.length && <div className="network-notice"><p>Для источника «{sourceName[source]}» пока нет доступных прогонов. Завершённые и прерванные наблюдения будут сохранены с их охватом и финансовым учётом.</p></div>}
    {!!runs?.length && <ul className="network-run-list">{runs.map((run) => <li key={run.runId}><div><Link href={'/benchmarks/network/' + run.runId}>{run.selection.workloadId} · seed {run.seed}</Link><small>{date(run.createdAt)} · {run.selection.configId}</small></div><span>{lifecycle[run.lifecycle]}<small>{completeness[run.completeness]}</small></span><div><strong>{formatInteger(run.progress.finalizedWei)} wei</strong><small>Финализировано {formatInteger(run.progress.finalized)} / {formatInteger(run.progress.planned)} событий</small></div></li>)}</ul>}
  </section>
}

export function BenchmarkNetworkResult({ s, id }: { s: Session; id: string }) {
  const read = useRead(() => call('benchmark-network/runs/' + encodeURIComponent(id), networkRun), s.userId + '/' + s.authRevision + '/' + id)
  const latest = useRef(read)
  latest.current = read
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>, delay = 5000
    const tick = () => {
      const current = latest.current
      if (current.data?.finishedAt && !current.data.needsResume) return
      if (!document.hidden) {
        current.refreshMetadata()
        delay = current.error ? Math.min(30000, delay * 2) : 5000
      }
      timer = setTimeout(tick, delay)
    }
    timer = setTimeout(tick, delay)
    return () => clearTimeout(timer)
  }, [id, s.userId, s.authRevision])
  const run = read.data
  return <div className="network-workbench">
    <Link className="method-text-link" href={'/benchmarks' + (run ? '?source=' + run.source : '')}>← Все исследовательские прогоны</Link>
    <Heading title="Сетевое наблюдение BlobBus"><button onClick={read.refreshMetadata}>Обновить наблюдение</button></Heading>
    <ErrorBox message={read.error} />
    <SnapshotStatus lastSuccessAt={read.lastSuccessAt} stale={read.stale} />
    {!run && !read.error && <Loading />}
    {run && <>
      <section className="network-run-header"><div><p className="method-eyebrow">{sourceName[run.source]} · {run.provenance}</p><h2>{run.selection.workloadId} · seed {run.seed}</h2><p>{lifecycle[run.lifecycle]} · {phase[run.phase]} · {completeness[run.completeness]}</p></div><span className="method-chip">B7 / Chain ID {run.chainId}</span></section>
      {run.errorCode && <div className="network-notice"><p>{networkReason(run.errorCode)}</p><small>Код: {run.errorCode}</small></div>}
      <div className="network-money">{([
        ['Финализированный расход', run.progress.finalizedWei], ['Предварительный расход', run.progress.provisionalWei], ['Верхний резерв', run.progress.upperReservedWei],
      ] as const).map(([label, value]) => <div key={label}><span>{label}</span><strong>{formatInteger(value)}</strong><small>wei</small></div>)}</div>
      <section className="network-observation" aria-label="Охват сетевого прогона"><h2>Путь предложенного входа</h2><dl className="network-counts">{([
        ['Запланировано', run.progress.planned], ['Предложено', run.progress.offered], ['Принято', run.progress.accepted],
        ['Включено', run.progress.included], ['Финализировано', run.progress.finalized], ['Проверено и доступно', run.progress.verifiedAvailable],
      ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{formatInteger(value)}</dd></div>)}</dl><p>Отклонено: {formatInteger(run.progress.rejected)} · неясных исходов приёма: {formatInteger(run.progress.unknownAdmissions)} · цензурировано: {formatInteger(run.progress.censored)}.</p><p>Проверенные сетевые данные и подтверждение бизнес-применения — отдельные этапы. Применение consumer этим прогоном не наблюдается.</p></section>
      {canOperate(s) && (run.actorId === s.userId || s.scopes.includes('operations:read')) && <NetworkRunActions key={run.runId} s={s} run={run} updated={read.refreshMetadata} />}
      <section className="network-receipts"><div className="method-section-top"><h2>Наблюдаемые квитанции</h2><span>{formatInteger(run.progress.paidTransactions)} оплаченных · {formatInteger(run.progress.paidRevertedTransactions)} reverted</span></div><p className="network-scope-note">Стоимость вычисляется из gasUsed × effectiveGasPrice и blobGasUsed × blobGasPrice. Учитываются оплаченные неуспешные транзакции; предварительные и orphaned-квитанции отмечены отдельно.</p>{!run.receipts.length ? <p>Квитанций в последнем наблюдении пока нет.</p> : <div className="network-receipt-list">{run.receipts.map((receipt) => <details key={receipt.transactionHash + receipt.blockHash}><summary><span>{receipt.transport} · блок {formatInteger(receipt.blockNumber)}</span><span>{receiptState[receipt.state]}{!receipt.success && ' · REVERTED'}</span><strong>{formatInteger(receipt.actualWei)} wei</strong></summary><dl className="network-facts"><dt>Транзакция</dt><dd><Copy value={receipt.transactionHash} /></dd><dt>Блок</dt><dd><Copy value={receipt.blockHash} /></dd><dt>Исполнение</dt><dd>{formatInteger(receipt.gasUsed)} gas × {formatInteger(receipt.effectiveGasPrice)} wei</dd><dt>Blob gas</dt><dd>{formatInteger(receipt.blobGasUsed)} × {formatInteger(receipt.blobGasPrice)} wei</dd></dl></details>)}</div>}</section>
      <section className="network-provenance"><div className="method-section-top"><h2>Происхождение результата</h2><a className="method-text-link" href={'/bff/v1/benchmark-network/runs/' + run.runId + '/export'} download>Скачать наблюдение JSON</a></div><p>Сохранённый вход, политика и контекст сети закреплены для этого прогона. Итог сохраняет неполный охват и незавершённые расходы.</p><details><summary>Манифест, политика и контрольные суммы</summary><dl className="network-facts">{([
        ['Приложение', run.appId], ['Registry', run.registry], ['Genesis hash', run.genesisHash], ['SHA-256 манифеста', run.manifestDigest],
        ['SHA-256 политики', run.policyDigest], ['SHA-256 входа', run.workloadSha256], ['Ревизия кода', run.releaseCommit],
      ] as const).map(([label, value]) => <div className="network-fact-pair" key={label}><dt>{label}</dt><dd><Copy value={value} /></dd></div>)}<dt>Источник / окружение</dt><dd>{run.source} / {run.environment}</dd><dt>Предельный расход</dt><dd>{formatInteger(run.selection.budgetLimitWei)} wei</dd><dt>SHA-256 итогового результата</dt><dd>{run.resultSha256 ? <Copy value={run.resultSha256} /> : 'Итог ещё не зафиксирован'}</dd></dl></details><details><summary>Границы наблюдения</summary><ul className="network-reasons">{run.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}</ul></details></section>
    </>}
  </div>
}

function NetworkRunActions({ s, run, updated }: { s: Session; run: NetworkRun; updated: () => void }) {
  const stop = useNetworkCommand(s, run.runId + '/stop', 'benchmark-network/runs/' + run.runId + '/stop', networkStop)
  const resume = useNetworkCommand(s, run.runId + '/resume', 'benchmark-network/runs/' + run.runId + '/resume', networkResume)
  const [reason, setReason] = useState('Остановить новый приём и сверить отправленные транзакции')
  const [notice, setNotice] = useState('')
  const stoppable = ['PREPARING', 'RUNNING'].includes(run.lifecycle)
  const complete = () => { setNotice('Команда принята. Состояние уточняется по сохранённому прогону.'); updated() }
  if (!stoppable && !run.needsResume && !stop.pending && !resume.pending && !stop.recovery && !resume.recovery && !stop.recoveryNotice && !resume.recoveryNotice) return null
  return <section className="network-run-actions" aria-label="Управление сетевым прогоном">
    <h2>{run.needsResume ? 'Наблюдение требует продолжения' : 'Управление наблюдением'}</h2>
    {run.needsResume && <p>Продолжение восстанавливает сохранённый прогон. Пока исходное окно приёма не истекло и остановка не принята, могут быть предложены оставшиеся события в уже одобренном бюджете. После остановки, истечения окна или завершения остаётся только сверка отправленных транзакций.</p>}
    {(stoppable || stop.pending) && <><Field title="Причина остановки сетевого прогона"><input value={stop.pending?.body.reason ?? reason} maxLength={500} disabled={stop.busy || !!stop.pending} onChange={(event) => setReason(event.target.value)} /></Field><button disabled={!stop.ready || stop.busy || (!stop.pending && !reason.trim())} onClick={() => void stop.send({ reason }, complete)}>{stop.busy ? 'Уточняем остановку…' : stop.pending ? 'Повторить запрос остановки' : 'Остановить приём и сверить расход'}</button></>}
    {(run.needsResume || resume.pending) && <button disabled={!resume.ready || resume.busy || stop.busy} onClick={() => void resume.send({}, complete)}>{resume.busy ? 'Уточняем продолжение…' : resume.pending ? 'Повторить запрос продолжения' : 'Продолжить сохранённый прогон'}</button>}
    <ErrorBox message={stop.error} /><ErrorBox message={resume.error} />{notice && <p role="status">{notice}</p>}
    <CommandRecovery command={stop} label="остановка сетевого прогона" listHref={'/benchmarks?source=' + run.source} />
    <CommandRecovery command={resume} label="продолжение сетевого прогона" listHref={'/benchmarks?source=' + run.source} />
  </section>
}
