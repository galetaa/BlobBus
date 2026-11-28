import { RunCommand } from './benchmark-execution'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import {
  diskSnapshot,
  reviewCatalog,
  reviewSelection,
  reviewOperation,
  preflightReport,
  type ReviewSelection,
} from '@blobbus/config/benchmark-review'
import { ApiError, call, useRead, type Session } from './api'
import { ErrorBox, Field, Loading } from './shared'

const request = reviewSelection.extend({
  reason: z.string().min(1).max(500),
  dryRun: z.literal(true),
})
const ticket = z.strictObject({
  key: z.uuid(),
  body: request,
  operationId: z.uuid().optional(),
})
type Ticket = z.infer<typeof ticket>
type Catalog = z.infer<typeof reviewCatalog>
type Report = z.infer<typeof preflightReport>
const format = (value: string | number) => BigInt(value).toLocaleString('ru-RU')
const priceReasons = {
  GAS_CAP: 'Превышен лимит газа',
  FEE_CAP: 'Превышен лимит цены газа',
  BUDGET_EXHAUSTED: 'Недостаточно бюджета',
  INSUFFICIENT_BALANCE: 'Недостаточно средств',
  ESTIMATE_UNAVAILABLE: 'Нет оценки газа',
}
type Measured = Report & { storage: z.infer<typeof diskSnapshot> }
function ReviewResult({ report: r }: { report: Measured }) {
  const quote = r.firstSingletonQuote
  return (
    <section aria-label="Результат проверки">
      <h3>
        {r.startAllowed && r.storage.state === 'AVAILABLE'
          ? 'Проверка пройдена'
          : 'Запуск с этими параметрами невозможен'}
      </h3>
      <p>
        {r.fork} · BB-{r.protocolVersion} · codec {r.codecVersion} ·{' '}
        {r.manifest.version}
      </p>
      <dl className="bench-values">
        <dt>Предложенные события</dt>
        <dd>
          {format(r.workload.offered)} · прогрев {format(r.workload.warmup)},
          основной интервал {format(r.workload.steady)}
        </dd>
        <dt>Минимальный объём входа и манифеста</dt>
        <dd>{format(r.minimumOutputBytes)} байт</dd>
        <dt>Свободно в каталоге прогона на момент проверки</dt>
        <dd>
          {r.storage.availableBytes === null
            ? 'Каталог недоступен для записи'
            : format(r.storage.availableBytes) + ' байт'}
          {r.storage.state === 'INSUFFICIENT' &&
            ' · недостаточно места для входа и манифеста'}
        </dd>
        <dt>Бюджет на политику</dt>
        <dd>{format(r.manifest.resources.totalBudgetWei)} wei</dd>
        <dt>SHA-256 подписанного входа</dt>
        <dd>{r.workload.cohortGzipSha256}</dd>
        <dt>SHA-256 проверки</dt>
        <dd>{r.reviewSha256}</dd>
      </dl>
      {quote && (
        <>
          <h3>Оценка первой транзакции</h3>
          <p>
            Пакет {format(quote.batchBytes)} байт · лимит сети{' '}
            {format(quote.networkGasCap)} gas
          </p>
          {[quote.calldata, quote.blob].map((b) => (
            <p key={b.transport}>
              <strong>{b.transport}</strong> ·{' '}
              {b.feasible
                ? 'оценка ' +
                  format(b.estimatedWei) +
                  ' wei, верхний резерв ' +
                  format(b.upperWei) +
                  ' wei'
                : priceReasons[b.reason]}{' '}
              · gas limit {format(b.gasLimit)}
            </p>
          ))}
        </>
      )}
      <details>
        <summary>Манифест и параметры политик</summary>
        <pre className="bench-manifest">
          {JSON.stringify(r.manifest, null, 2)}
        </pre>
      </details>
    </section>
  )
}
function ReviewForm({ s, plan }: { s: Session; plan: Catalog }) {
  const storage = 'bb-preflight/' + s.userId + '/' + plan.designSha256
  const [values, setValues] = useState<ReviewSelection>({
      profileId: plan.profiles[0]!.id,
      seed: plan.seeds.smoke[0]!,
      content: plan.defaults.content[0]!,
      fee: plan.feeProfiles.includes('medium')
        ? 'medium'
        : plan.feeProfiles[0]!,
      preset: 'paired',
      budgetLimitWei: plan.maxBudgetWei,
    }),
    [reason, setReason] = useState('Проверка ресурсов локальной симуляции'),
    [saved, setSaved] = useState<Ticket | null>(null),
    [report, setReport] = useState<Measured | null>(null),
    [ready, setReady] = useState(false),
    [sending, setSending] = useState(false),
    [state, setState] = useState(''),
    [error, setError] = useState('')
  useEffect(() => {
    const raw = sessionStorage.getItem(storage)
    if (raw)
      try {
        const previous = ticket.parse(JSON.parse(raw))
        if (!plan.profiles.some((row) => row.id === previous.body.profileId))
          throw Error('Unknown stored profile')
        setValues(reviewSelection.strip().parse(previous.body))
        setReason(previous.body.reason)
        setSaved(previous)
      } catch {
        sessionStorage.removeItem(storage)
      }
    setReady(true)
  }, [storage])
  const op = saved?.operationId
  useEffect(() => {
    if (!op) return
    let active = true,
      timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const v = await call('operations/' + op, reviewOperation)
        if (!active) return
        if (v.status === 'SUCCEEDED' && v.result) {
          const data = await call(
            'benchmark-reviews/' + v.result.reviewId,
            preflightReport,
          )
          if (active) {
            setReport({ ...data, storage: v.result.storage })
            setState('')
            setError('')
          }
          return
        }
        if (v.status === 'FAILED')
          throw new ApiError('BENCHMARK_REVIEW_FAILED', 422)
        setState(
          v.status === 'RUNNING'
            ? 'Проверяем подписанный вход и стоимость транспорта…'
            : 'Проверка в очереди…',
        )
        setError('')
      } catch (e) {
        if (!active) return
        setError(e instanceof Error ? e.message : 'Ошибка проверки.')
        if (e instanceof ApiError && e.status < 500) {
          sessionStorage.removeItem(storage)
          setSaved(null)
          setState('')
          return
        }
      }
      timer = setTimeout(poll, 1000)
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [op, storage])
  function changed() {
    if (saved || report)
      setState('Параметры изменились. Выполните проверку ещё раз.')
    sessionStorage.removeItem(storage)
    setSaved(null)
    setReport(null)
    setError('')
  }
  function edit<K extends keyof ReviewSelection>(
    name: K,
    value: ReviewSelection[K],
  ) {
    changed()
    setValues((v) => ({ ...v, [name]: value }))
  }
  async function submit() {
    const req =
      saved && !saved.operationId
        ? saved
        : {
            key: crypto.randomUUID(),
            body: { ...values, dryRun: true as const, reason },
          }
    setSending(true)
    setError('')
    setState('')
    setReport(null)
    try {
      sessionStorage.setItem(storage, JSON.stringify(req))
      setSaved(req)
      const v = await call(
        'benchmark-runs',
        reviewOperation,
        'POST',
        req.body,
        { 'idempotency-key': req.key, 'x-csrf-token': s.csrfToken },
      )
      const next = { ...req, operationId: v.operationId }
      sessionStorage.setItem(storage, JSON.stringify(next))
      setSaved(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка запроса.')
      if (e instanceof ApiError && e.status < 500) {
        sessionStorage.removeItem(storage)
        setSaved(null)
      }
    } finally {
      setSending(false)
    }
  }
  const profile = plan.profiles.find((p) => p.id === values.profileId)!
  const payloadSizes = profile.payloadBytes
  const locked = sending || !!(saved && !saved.operationId)
  const options = (items: readonly (string | number)[]) =>
    items.map((v) => (
      <option key={v} value={v}>
        {v}
      </option>
    ))
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <p>Локальная симуляция · {plan.version} · один повтор на seed</p>
      <Field title="Профиль нагрузки">
        <select
          disabled={locked}
          value={values.profileId}
          onChange={(e) => edit('profileId', e.target.value)}
        >
          {options(plan.profiles.map((r) => r.id))}
        </select>
      </Field>
      <p>
        {profile.arrivalsPerSecond} события/с ·{' '}
        {profile.producerCount ?? plan.defaults.producerCount} производителей ·{' '}
        {profile.hotProducer
          ? profile.hotProducer.lanes + ' потоков горячего производителя'
          : plan.defaults.lanesPerProducer + ' поток на производителя'}
        . Классы обслуживания{' '}
        {(profile.classPercent ?? plan.defaults.classPercent).join(' / ')} %.
        Прогрев {plan.timelineMs.warmup / 1000} с, основной интервал{' '}
        {plan.timelineMs.steady / 1000} с.
      </p>
      <details>
        <summary>Распределение нагрузки</summary>
        <dl className="bench-values">
          <dt>Размер payload</dt>
          <dd>
            {typeof payloadSizes === 'number'
              ? format(payloadSizes) + ' байт'
              : payloadSizes.bytes
                  .map(
                    (n, i) =>
                      format(n) + ' байт (' + payloadSizes.percent[i] + ' %)',
                  )
                  .join(', ')}
          </dd>
          <dt>Модель поступления</dt>
          <dd>
            {plan.defaults.arrivalModel === 'poisson'
              ? 'Пуассоновский поток'
              : plan.defaults.arrivalModel}
            {profile.burst &&
              ' · всплеск до ' +
                profile.burst.arrivalsPerSecond +
                ' событий/с на ' +
                profile.burst.durationMs / 1000 +
                ' с каждые ' +
                profile.burst.everyMs / 1000 +
                ' с'}
          </dd>
          <dt>Веса производителей</dt>
          <dd>
            {(profile.producerWeights ?? plan.defaults.producerWeights).join(
              ' / ',
            )}
          </dd>
          {profile.hotProducer && (
            <>
              <dt>Доля горячего производителя</dt>
              <dd>{profile.hotProducer.offeredPercent} %</dd>
            </>
          )}
          <dt>Интервал завершения принятых событий</dt>
          <dd>{plan.timelineMs.drain / 1000} с</dd>
        </dl>
      </details>
      <Field title="Seed симуляции">
        <select
          disabled={locked}
          value={values.seed}
          onChange={(e) => edit('seed', e.target.value)}
        >
          {Object.entries(plan.seeds).map(([group, seeds]) => (
            <optgroup label={group} key={group}>
              {options(seeds)}
            </optgroup>
          ))}
        </select>
      </Field>
      <Field title="Содержимое событий">
        <select
          disabled={locked}
          value={values.content}
          onChange={(e) =>
            edit('content', reviewSelection.shape.content.parse(e.target.value))
          }
        >
          {options(plan.defaults.content)}
        </select>
      </Field>
      <Field title="Профиль комиссий">
        <select
          disabled={locked}
          value={values.fee}
          onChange={(e) =>
            edit('fee', reviewSelection.shape.fee.parse(e.target.value))
          }
        >
          {options(plan.feeProfiles)}
        </select>
      </Field>
      <Field title="Сравниваемые политики">
        <select
          disabled={locked}
          value={values.preset}
          onChange={(e) =>
            edit('preset', reviewSelection.shape.preset.parse(e.target.value))
          }
        >
          <option value="paired">Все восемь политик</option>
          <option value="training-grid">Сетка обучения</option>
          {options(plan.policies)}
        </select>
      </Field>
      <Field title="Лимит бюджета, wei">
        <input
          required
          inputMode="numeric"
          pattern="0|[1-9][0-9]{0,77}"
          disabled={locked}
          value={values.budgetLimitWei}
          onChange={(e) => edit('budgetLimitWei', e.target.value)}
        />
      </Field>
      <Field title="Причина проверки">
        <input
          required
          maxLength={500}
          disabled={locked}
          value={reason}
          onChange={(e) => {
            changed()
            setReason(e.target.value)
          }}
        />
      </Field>
      <button disabled={!ready || sending || !!(saved?.operationId && !report)}>
        {saved && !saved.operationId
          ? 'Повторить запрос проверки'
          : 'Проверить параметры'}
      </button>
      <ErrorBox message={error} />
      {state && <p role="status">{state}</p>}
      {report && <ReviewResult report={report} />}
      {report && op && (
        <RunCommand
          s={s}
          path="benchmark-runs"
          identity={'start/' + op}
          body={{
            ...values,
            dryRun: false,
            reason,
            reviewId: op,
            reviewSha256: report.reviewSha256,
          }}
          label="Запустить симуляцию"
          disabled={
            !report.startAllowed || report.storage.state !== 'AVAILABLE'
          }
        />
      )}
    </form>
  )
}
export function BenchmarkReview({ s }: { s: Session }) {
  const read = useRead(
    () => call('benchmark-profiles', reviewCatalog),
    s.userId,
  )
  return (
    <details className="panel form">
      <summary>Подготовить прогон</summary>
      {read.data ? (
        <ReviewForm key={s.userId} s={s} plan={read.data} />
      ) : read.error ? (
        <>
          <ErrorBox message={read.error} />
          <button onClick={read.refresh}>Обновить профили</button>
        </>
      ) : (
        <Loading />
      )}
    </details>
  )
}
