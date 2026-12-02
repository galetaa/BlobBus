import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  researchCapabilities, researchSelection, researchPreflight, researchRunView, researchReport,
  researchPreflightCommand, researchStartCommand, researchStopCommand,
  type ResearchSelection, type ResearchPreflight, type ResearchRunView, type ResearchReport,
} from '@blobbus/config/benchmark-research'
import { call, date, useRead, type Session } from './api'
import { Copy, ErrorBox, Field, Heading, Loading, SnapshotStatus } from './shared'
import { useActivePolling } from './use-active-polling'
import { useResearchCommand } from './research-command'
import { CommandRecovery } from './command-recovery'

const base = 'research-benchmarks'
const runList = z.object({ items: z.array(researchRunView) })
const whole = (value: string | number) => BigInt(value).toLocaleString('ru-RU')
const states: Record<ResearchRunView['lifecycle'], string> = {
  PREPARING: 'Подготовка', RUNNING: 'Выполняется', STOPPING: 'Завершение с сохранением результата',
  COMPLETED: 'Прогон завершён', STOPPED: 'Остановлен пользователем', FAILED: 'Завершён с ошибкой',
}
const profileNames: Record<ResearchSelection['profileId'], string> = {
  'W1-01': 'W1 · редкий поток, 0,1 события/с', 'W1-1': 'W1 · равномерный поток, 1 событие/с',
  'W4-5-1': 'W4 · один поток на производителя', 'W4-5-100': 'W4 · 100 потоков на производителя',
  'W6-duplicates-1': 'W6 · повторы 1% и некорректные события',
  'W6-duplicates-10': 'W6 · повторы 10% и некорректные события',
  'W7-outages': 'W7 · RPC, потеря ответа, реорганизация и архив',
}
const experiments: Record<ResearchSelection['experiment'], string> = {
  reference: 'Исходный метод', 'costWait-false': 'Без ожидания ради экономии',
  'transport-blob': 'Только BLOB', 'transport-calldata': 'Только CALLDATA',
  'selection-edf-only': 'Только приоритет по сроку (EDF)', 'selection-drr-only': 'Только справедливая доля (DRR)',
  'selection-per-lane-negative-control': 'Отрицательный контроль: доля по потокам',
  'normalReservePercent-0': 'Резерв обычного трафика 0%', 'normalReservePercent-20': 'Резерв обычного трафика 20%', 'normalReservePercent-40': 'Резерв обычного трафика 40%',
  'ewmaAlphaTenths-1': 'Чувствительность EWMA: α = 0,1', 'ewmaAlphaTenths-2': 'Чувствительность EWMA: α = 0,2', 'ewmaAlphaTenths-5': 'Чувствительность EWMA: α = 0,5',
  'guardMs-1000': 'Запас до срока 1 с', 'guardMs-2000': 'Запас до срока 2 с', 'guardMs-5000': 'Запас до срока 5 с',
  'archiveVerification-off-diagnostic-only': 'Диагностика: отключить проверку архива',
  'b6PrefixBytes-8192': 'B6: префикс 8 192 байта', 'b6PrefixBytes-32768': 'B6: префикс 32 768 байт',
  'b6PrefixBytes-65536': 'B6: префикс 65 536 байт', 'b6PrefixBytes-126748': 'B6: префикс 126 748 байт',
  'adverse-monotone-price-rise': 'Неблагоприятный случай: рост цены', 'adverse-long-sparse-tail': 'Неблагоприятный случай: редкий хвост', 'adverse-budget-starvation': 'Неблагоприятный случай: дефицит бюджета',
}
const policyNames: Record<string, string> = {
  calldata_immediate_v1: 'B0 · немедленный CALLDATA', calldata_batched_v1: 'B1 · пакеты CALLDATA',
  blob_full_timeout_v1: 'B2 · BLOB по заполнению/таймауту', bam_like_v1: 'B3 · BAM-подобная политика',
  auto_current_v1: 'B4 · выбор по текущей цене', edf_drr_auto_v1: 'B5 · EDF/DRR и текущая цена',
  amfs_adapt_v1: 'B6 · AMFS-подобная адаптация', blobbus_v1: 'B7 · BlobBus',
}

export function ResearchLab({ s }: { s: Session }) {
  const router = useRouter(), reviewId = typeof router.query.review === 'string' && z.uuid().safeParse(router.query.review).success ? router.query.review : ''
  const catalog = useRead(() => call(base + '/catalog', researchCapabilities), s.userId + s.authRevision)
  const review = useRead(() => reviewId ? call(base + '/preflights/' + reviewId, researchPreflight) : Promise.resolve(null), reviewId)
  const runs = useRead(() => call(base + '/runs', runList), s.userId + s.authRevision)
  useActivePolling(review.refreshMetadata, 'research-review/' + reviewId, Boolean(review.error), Boolean(reviewId && (!review.data || ['PENDING', 'RUNNING'].includes(review.data.status))))
  useActivePolling(runs.refreshMetadata, 'research-list/' + s.userId, Boolean(runs.error))
  return <>
    <Link href="/benchmarks">Все режимы Benchmark Lab</Link>
    <Heading title="Исследование метода" />
    <section className="panel form research-intro">
      <p className="method-eyebrow">Модельные данные · диагностический прогон</p>
      <h2>Что даёт каждый механизм BlobBus</h2>
      <p>Измените один фактор или воспроизведите отказ. Подписанный вход одинаков для выбранных политик; результат показывает цену, задержку и долю событий, которые удалось проверить и применить.</p>
      <p>W6 проверяет обработку повторов и некорректных событий. W7 исполняет потерю ответа RPC, восстановление после реорганизации и недоступность архива.</p>
      <p className="muted">Это ограниченный диагностический запуск. Статистическое исследование требует полной матрицы training/held-out и независимых повторов; один прогон не доказывает универсальную экономию.</p>
    </section>
    <ErrorBox message={catalog.error} />
    {!catalog.data && !catalog.error && <Loading />}
    {catalog.error && <button onClick={catalog.refresh}>Перечитать каталог исследований</button>}
    {catalog.data && <ResearchForm s={s} plan={catalog.data} review={review.data ?? null}
      onReview={v => { void router.replace({ pathname: '/benchmarks/research', query: { review: v.reviewId } }) }} />}
    <ErrorBox message={review.error} />
    {reviewId && !review.data && !review.error && <Loading />}
    {review.error && <button onClick={review.refresh}>Проверить подготовку</button>}
    <section className="panel form">
      <div className="paneltitle"><h2>Сохранённые исследования</h2><button onClick={runs.refresh}>Обновить исследования</button></div>
      <ErrorBox message={runs.error} /><SnapshotStatus lastSuccessAt={runs.lastSuccessAt} stale={runs.stale} />
      {!runs.data && !runs.error && <Loading />}
      {runs.data?.items.length === 0 && <p>Исследований пока нет. Начните с проверки выбранных параметров.</p>}
      <ul className="bench-runs">{runs.data?.items.map(run => <li key={run.runId}>
        <Link href={'/benchmarks/research/' + run.runId}>{run.selection.profileId} · {experiments[run.selection.experiment]}</Link>
        <span>{states[run.lifecycle]} · {date(run.createdAt)}</span><span>Модель · {run.selection.preset === 'paired' ? 'B0–B7' : policyNames[run.selection.preset]}</span>
      </li>)}</ul>
    </section>
  </>
}

function ResearchForm({ s, plan, review, onReview }: { s: Session; plan: z.infer<typeof researchCapabilities>; review: ResearchPreflight | null; onReview: (v: ResearchPreflight) => void }) {
  const router = useRouter()
  const [selection, setSelection] = useState<ResearchSelection>({
    profileId: 'W6-duplicates-10', seed: '1', content: 'pseudorandom', fee: 'medium', preset: 'paired', experiment: 'reference', budgetLimitWei: plan.limits.maxBudgetWei,
  }), [reason, setReason] = useState(''), [clock, setClock] = useState(Date.now())
  const imported = useRef('')
  useEffect(() => {
    if (review && imported.current !== review.reviewId) { imported.current = review.reviewId; setSelection(review.selection) }
  }, [review])
  useEffect(() => { const timer = window.setInterval(() => setClock(Date.now()), 5000); return () => window.clearInterval(timer) }, [])
  const prepare = useResearchCommand(s, plan.catalog.catalogSha256 + '/preflight', base + '/preflights', researchPreflightCommand, researchPreflight)
  const start = useResearchCommand(s, plan.catalog.catalogSha256 + '/start', base + '/runs', researchStartCommand, researchRunView)
  const variant = plan.catalog.variants.find(v => v.id === selection.experiment)!
  const compatible = (selection.preset === 'paired' || variant.targetPresets.includes(selection.preset)) && !(selection.profileId.startsWith('W6') || selection.profileId.startsWith('W7') ? variant.adverse !== null : false)
  const valid = researchSelection.safeParse(selection).success && BigInt(selection.budgetLimitWei || '0') <= BigInt(plan.limits.maxBudgetWei)
  const same = review && Object.keys(selection).every(key => selection[key as keyof ResearchSelection] === review.selection[key as keyof ResearchSelection])
  const fresh = Boolean(review && review.status === 'READY' && review.preview && same && Date.parse(review.expiresAt) > clock)
  const disabled = !prepare.ready || !start.ready || prepare.busy || Boolean(prepare.pending) || start.busy || Boolean(start.pending)
  const allowed = plan.canRun && s.role !== 'viewer'
  const change = <K extends keyof ResearchSelection>(key: K, value: ResearchSelection[K]) => setSelection(old => ({ ...old, [key]: value }))
  const launch = (v: ResearchRunView) => { void router.push('/benchmarks/research/' + v.runId) }
  return <section className="panel form research-form">
    <h2>Один вопрос — один воспроизводимый прогон</h2>
    {!allowed && <p role="status">Запуск доступен владельцу, оператору или исследователю в назначенном приложении. Просмотр сохранённых результатов остаётся доступен.</p>}
    <fieldset disabled={!allowed || disabled}>
      <Field title="Сценарий исследования"><select value={selection.profileId} onChange={e => change('profileId', researchSelection.shape.profileId.parse(e.target.value))}>
        {plan.allowedProfiles.map(id => <option key={id} value={id}>{profileNames[id]}</option>)}
      </select></Field>
      <Field title="Изменяемый фактор"><select value={selection.experiment} onChange={e => change('experiment', researchSelection.shape.experiment.parse(e.target.value))}>
        {plan.catalog.variants.map(v => <option key={v.id} value={v.id}>{experiments[v.id]}</option>)}
      </select></Field>
      <Field title="Политики для сравнения"><select value={selection.preset} onChange={e => change('preset', researchSelection.shape.preset.parse(e.target.value))}>
        <option value="paired">Все восемь политик B0–B7 на одинаковом входе</option>
        {Object.entries(policyNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></Field>
      <Field title="Модельный бюджет на политику, wei"><input inputMode="numeric" maxLength={78} value={selection.budgetLimitWei} onChange={e => change('budgetLimitWei', e.target.value)} /></Field>
      <Field title="Вопрос или причина исследования"><input maxLength={500} value={reason} onChange={e => setReason(e.target.value)} placeholder="Например: как повторы влияют на цену и применение" /></Field>
    </fieldset>
    <p className="muted">Seed {plan.limits.seed} · вход pseudorandom · комиссии medium. Не более {whole(plan.limits.maxOffered)} предложений и {whole(plan.limits.maxPolicyOffers)} наблюдений «предложение × политика». Один активный прогон.</p>
    {!compatible && <p role="alert">Фактор неприменим к выбранной комбинации. Поддерживаемые политики: {variant.targetPresets.map(p => policyNames[p]).join(', ')}. Неблагоприятные ценовые сценарии запускаются отдельно от W6/W7.</p>}
    {variant.diagnosticOnly && <p className="err" role="status">Отключение проверки архива — только диагностический контроль. Такой результат не подтверждает проверенную доставку и не меняет production reader.</p>}
    {variant.negativeControl && <p role="status">Это намеренно ослабленная политика для проверки преимущества распределения по производителям. Production алгоритм не меняется.</p>}
    {variant.equalsReference && variant.id !== 'reference' && <p>Это контрольное значение совпадает с исходными настройками метода.</p>}
    <ErrorBox message={prepare.error || start.error} />
    <CommandRecovery command={prepare} label="подготовка исследования" listHref="/benchmarks/research" />
    <CommandRecovery command={start} label="запуск исследования" listHref="/benchmarks/research" />
    {prepare.pending && <p role="status">Сохранена прежняя команда проверки. Повтор использует те же параметры и ключ.</p>}
    <button disabled={!allowed || !prepare.ready || Boolean(start.recovery) || prepare.busy || start.busy || Boolean(start.pending) || (!prepare.pending && (!compatible || !valid || !reason.trim()))}
      onClick={() => void prepare.send({ ...selection, reason }, onReview)}>{prepare.busy ? 'Отправляется…' : prepare.pending ? 'Повторить прежнюю проверку' : 'Проверить исследовательский прогон'}</button>
    {review && <div className="research-preview">
      <h3>Проверка параметров</h3>
      {['PENDING', 'RUNNING'].includes(review.status) && <p role="status">Готовится подписанный вход и манифест. Публикации в сеть нет.</p>}
      {review.status === 'FAILED' && <p role="alert">Проверка завершилась ошибкой: {review.error}. Уменьшите объём или выберите одну политику, если превышен лимит.</p>}
      {review.preview && <>
        <dl className="bench-values"><dt>Предложено запросов</dt><dd>{whole(review.preview.workload.offered)}</dd>
          <dt>Уникальных идентификаторов</dt><dd>{whole(review.preview.workload.uniqueEventIds)}</dd>
          <dt>Политик</dt><dd>{review.preview.policies.length}</dd><dt>Горизонт модели</dt><dd>{whole(review.preview.manifest.horizonMs)} мс</dd>
          <dt>Проверка действительна до</dt><dd>{date(review.expiresAt)}</dd></dl>
        <p>Доступность транспорта и модельного бюджета оценивается при каждом решении. Предварительная проверка фиксирует вход, а не обещает успешную доставку.</p>
        {Object.entries(review.preview.workload.injections).length > 0 && <p>Инъекции входа: {Object.entries(review.preview.workload.injections).map(([key, count]) => key + ': ' + count).join(' · ')}.</p>}
        {review.preview.failureTimeline.length > 0 && <details><summary>Временная шкала отказов</summary><ul>{review.preview.failureTimeline.map((f, i) => <li key={i}>{f.observedAtMs} мс · {f.kind} · {'depth' in f ? 'глубина ' + f.depth : f.state}</li>)}</ul></details>}
        <details><summary>Неизменяемый манифест и контрольные суммы</summary><Copy value={review.preview.previewSha256} /><pre>{JSON.stringify(review.preview.manifest, null, 2)}</pre></details>
        {!same && <p role="status">Параметры изменены. Перед запуском нужна новая проверка.</p>}
        {same && !fresh && <p role="status">Срок предварительной проверки истёк. Выполните её снова.</p>}
      </>}
      <button className="primary" disabled={!allowed || !start.ready || Boolean(prepare.recovery) || start.busy || prepare.busy || Boolean(prepare.pending) || (!start.pending && (!fresh || !reason.trim()))}
        onClick={() => void start.send(start.pending?.body ?? { reviewId: review.reviewId, previewSha256: review.preview?.previewSha256 ?? '', reason }, launch)}>
        {start.busy ? 'Запуск подтверждается…' : start.pending ? 'Повторить прежнюю команду запуска' : 'Запустить исследование'}
      </button>
    </div>}
    {!review && start.pending && <button disabled={start.busy || !start.ready} onClick={() => void start.send(start.pending!.body, launch)}>Проверить прежний запуск</button>}
  </section>
}

export function ResearchRun({ id, s }: { id: string; s: Session }) {
  const read = useRead(() => call(base + '/runs/' + encodeURIComponent(id), researchRunView), id + s.userId)
  const r = read.data
  const terminal = r && ['COMPLETED', 'STOPPED', 'FAILED'].includes(r.lifecycle)
  useActivePolling(read.refreshMetadata, 'research-run/' + id, Boolean(read.error), !terminal)
  const report = useRead(() => r?.reportUrl && r.resultSha256 ? call(base + '/runs/' + id + '/report', researchReport) : Promise.resolve(null), id + '/' + (r?.resultSha256 ?? ''))
  const stop = useResearchCommand(s, id + '/stop', base + '/runs/' + id + '/stop', researchStopCommand, researchRunView)
  const [reason, setReason] = useState('')
  return <>
    <Link href="/benchmarks/research">Все исследования метода</Link>
    <Heading title={r ? r.selection.profileId + ' · ' + experiments[r.selection.experiment] : 'Исследовательский прогон'}><button onClick={read.refresh}>Обновить прогон</button></Heading>
    <ErrorBox message={read.error} /><SnapshotStatus lastSuccessAt={read.lastSuccessAt} stale={read.stale} />
    {!r && !read.error && <Loading />}
    {r && <>
      <section className="panel form">
        <p className="method-eyebrow">Модельные данные · {states[r.lifecycle]}</p>
        <h2>Воспроизводимый результат с явным охватом</h2>
        <p>{r.selection.preset === 'paired' ? 'Восемь политик на одном подписанном входе.' : policyNames[r.selection.preset] + '.'} Изменяемый фактор: {experiments[r.selection.experiment]}.</p>
        <dl className="bench-values"><dt>Начало</dt><dd>{r.startedAt ? date(r.startedAt) : 'Ожидается'}</dd><dt>Бюджет на политику</dt><dd>{whole(r.selection.budgetLimitWei)} wei (модель)</dd>
          <dt>{terminal ? 'Последняя фаза исполнителя' : 'Фаза'}</dt><dd>{r.progress?.phase ?? 'Ожидается первый замер'}</dd><dt>Запросов сгенерировано</dt><dd>{r.progress ? whole(r.progress.offered) : 'Нет замера'}</dd>
          <dt>Независимое воспроизведение</dt><dd>{({ PENDING: 'Ожидается', VERIFIED: 'Проверка журнала и повтор пройдены', FAILED: 'Проверка не пройдена', UNAVAILABLE: 'Проверка недоступна' })[r.verification.status]}</dd></dl>
        <p>Завершение генерации не означает финальность или применение всех событий. Неполные наблюдения остаются в результате.</p>
        {r.error && <p className="err" role="alert">Код завершения: {r.error}</p>}
        {r.verification.error && <p className="err" role="alert">Код проверки: {r.verification.error}</p>}
        {r.actorId === s.userId && s.role !== 'viewer' && !terminal && <div>
          <Field title="Причина остановки исследования"><input value={reason} maxLength={500} disabled={stop.busy || Boolean(stop.pending)} onChange={e => setReason(e.target.value)} /></Field>
          <p>Новые предложения прекратятся. Прогон сохранит незавершённые операции и доступные наблюдения.</p>
          <button disabled={!stop.ready || stop.busy || (!stop.pending && !reason.trim())} onClick={() => void stop.send({ reason }, () => read.refreshMetadata())}>{stop.pending ? 'Повторить прежнюю остановку' : 'Остановить исследование'}</button>
          <ErrorBox message={stop.error} />
        </div>}
        {r.actorId === s.userId && <CommandRecovery command={stop} label="остановка исследования" listHref="/benchmarks/research" />}
      </section>
      <ErrorBox message={report.error} />
      {report.error && <button onClick={report.refresh}>Перечитать результат</button>}
      {report.data && <ResearchResults report={report.data} run={r} />}
      <section className="panel form"><h2>Происхождение результата</h2><p>Run ID</p><Copy value={r.runId} />
        {r.resultSha256 && <><p>SHA-256 результата</p><Copy value={r.resultSha256} />
          <a className="button quiet" href={'/bff/v1/' + base + '/runs/' + id + '/report/download?sha256=' + r.resultSha256} download>{r.verification.status === 'VERIFIED' ? 'Скачать проверенный результат JSON' : 'Скачать результат JSON'}</a></>}
      </section>
    </>}
  </>
}

function ResearchResults({ report, run }: { report: ResearchReport; run: ResearchRunView }) {
  const results = report.result.results
  const sum = (row: (typeof results)[number], key: 'accepted' | 'canonicalFinalized' | 'uniqueFinalized' | 'applied' | 'applicationCensored' | 'rpcTimeUnknownConfirmed') => row.warmup[key] + row.steady[key]
  return <section className="panel research-results">
    <p className="method-eyebrow">Одинаковый вход · наблюдаемые последствия</p><h2>Стоимость вместе с доставкой</h2>
    <p>Суммы указаны точно в wei модели. «Финализировано» — включение в каноническую цепочку модели; «Проверено» дополнительно требует доступных валидных данных; «Применено» — непрерывной истории consumer.</p>
    {report.manifest.research.experiment.diagnosticOnly && <p className="err" role="alert">Проверка архива отключена только для диагностики. Такой контроль не считается проверенной доставкой.</p>}
    {run.verification.status !== 'VERIFIED' && <p className="err" role="status">Независимое воспроизведение этого результата пока не подтверждено.</p>}
    <p className="muted">Таблица прокручивается по горизонтали. Под ней доступны подробности каждой политики.</p>
    <div className="research-table-scroll" role="region" aria-label="Стоимость и охват по политикам" tabIndex={0}>
      <table><caption>Все предложенные события: {whole(report.result.offered)} запросов на политику, включая повторы</caption><thead><tr><th scope="col">Политика</th><th scope="col">Окончательные расходы, wei</th><th scope="col">Принято</th><th scope="col">Финализировано</th><th scope="col">Проверено</th><th scope="col">Применено</th><th scope="col">Нет применения к концу</th></tr></thead>
        <tbody>{results.map(row => <tr key={row.preset} className={row.preset === 'blobbus_v1' ? 'research-featured' : ''}>
          <th scope="row">{policyNames[row.preset]}</th><td>{whole(row.finalizedWei)}</td><td>{whole(sum(row, 'accepted'))}</td><td>{whole(sum(row, 'canonicalFinalized'))}</td><td>{whole(sum(row, 'uniqueFinalized'))}</td><td>{whole(sum(row, 'applied'))}</td><td>{whole(sum(row, 'applicationCensored'))}</td>
        </tr>)}</tbody></table>
    </div>
    <p>Расходы включают оплаченные revert и повторные транзакции. При различном охвате или незавершённых операциях сравнение одной суммы не доказывает экономию.</p>
    <div className="research-policy-details">{results.map(row => <details key={row.preset}>
      <summary>{policyNames[row.preset]} · {row.completeness} · {row.financialStatus}</summary>
      <dl className="bench-values"><dt>Неокончательные расходы</dt><dd>{whole(row.provisionalWei)} wei</dd><dt>Верхний резерв</dt><dd>{whole(row.upperReservedWei)} wei</dd>
        <dt>Оплаченные revert</dt><dd>{whole(row.paidSubtotalsWei.revert)} wei</dd><dt>Оплаченные дубликаты</dt><dd>{whole(row.paidSubtotalsWei.duplicate)} wei</dd>
        <dt>p95 приём → RPC, основной интервал</dt><dd>{row.steady.conditionalAcceptedToRpcP95Ms === null ? 'Нет наблюдений' : whole(row.steady.conditionalAcceptedToRpcP95Ms) + ' мс; только наблюдавшиеся отправки'}</dd>
        <dt>p95 создание → применение, основной интервал</dt><dd>{row.steady.conditionalOutboxToApplicationP95Ms === null ? 'Нет наблюдений' : whole(row.steady.conditionalOutboxToApplicationP95Ms) + ' мс; только применённые события'}</dd>
        <dt>Неизвестное время ответа RPC</dt><dd>{whole(sum(row, 'rpcTimeUnknownConfirmed'))}</dd><dt>Потерявшие каноничность включения</dt><dd>{whole(row.orphanedOccurrences)}</dd>
        <dt>UNKNOWN / ещё не включённые попытки</dt><dd>{whole(row.unknown)} / {whole(row.unmined)}</dd>
        <dt>Повторные admission-ответы</dt><dd>{whole(row.duplicateResponses)}</dd><dt>Блокированные потоки</dt><dd>{whole(row.blockedLanes)}</dd></dl>
      <h3>Наблюдавшиеся отказы и решения</h3><ul>{Object.entries(row.faultsObserved).map(([key, count]) => <li key={key}>{key}: {whole(count)}</li>)}</ul>
      <p>Отказы приёма: {Object.entries(row.refusals).map(([key, count]) => key + ': ' + whole(count)).join(' · ') || 'не наблюдались'}.</p>
      <p>Решения: {Object.entries(row.decisions).map(([key, count]) => key + ': ' + whole(count)).join(' · ') || 'нет наблюдений'}.</p>
      <details><summary>Распределение обслуживания по производителям</summary><ul>{row.serviceByProducer.map(p => <li key={p.producer}><code>{p.producer}</code> · {whole(p.bytes)} байт · EDF {whole(p.edfBytes)} · DRR {whole(p.drrBytes)}</li>)}</ul></details>
    </details>)}</div>
    <details><summary>Условия и ограничения модели</summary><p>{report.qualification}</p><p>Версия {report.manifest.version}; исходная версия {report.manifest.baseModelVersion}. Задержка reader в этом эксперименте задаётся детерминированной моделью, а не измерением сетевого оборудования.</p><Copy value={report.manifest.research.experimentSha256} /><pre>{JSON.stringify(report.manifest.research, null, 2)}</pre></details>
  </section>
}
