import { BenchmarkManifest } from './benchmark-manifest'
import { BenchmarkExport } from './benchmark-export'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { executionOperation } from '@blobbus/config/benchmark-view'
import { executionDetail } from '@blobbus/config/benchmark-review'
import { ApiError, call, date, type Session } from './api'
import { ErrorBox, Field, Heading } from './shared'

export const lifecycle = {
  PREPARING: 'Подготовка',
  RUNNING: 'Выполняется',
  STOPPING: 'Остановка и сверка',
  STOPPED: 'Остановлен',
  COMPLETED: 'Завершён',
  FAILED: 'Ошибка выполнения',
}
const phases = {
  GENERATING: 'Генерация событий',
  DRAINING: 'Обработка очереди',
  RECONCILING: 'Сверка отправленных транзакций',
  WRITING: 'Запись результатов',
}
const completeness = {
  UNRESOLVED: 'Есть незавершённые транзакции',
  CENSORED: 'Наблюдение ограничено',
  COMPLETE: 'Учёт завершён',
}
export function RunCommand({
  s,
  path,
  body,
  identity,
  label,
  onAccepted,
  disabled = false,
}: {
  s: Session
  path: string
  body: object
  identity: string
  label: string
  onAccepted?: (id: string) => void
  disabled?: boolean
}) {
  const router = useRouter(),
    guard = useRef(false)
  const storage = 'bb-run-command/' + s.userId + '/' + identity
  const [busy, setBusy] = useState(false),
    [repeat, setRepeat] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    setRepeat(!!sessionStorage.getItem(storage))
  }, [storage])
  async function submit() {
    if (guard.current) return
    guard.current = true
    setBusy(true)
    setError('')
    try {
      const old = sessionStorage.getItem(storage)
      const ticket = old
        ? z
            .object({ key: z.uuid(), body: z.record(z.string(), z.unknown()) })
            .parse(JSON.parse(old))
        : { key: crypto.randomUUID(), body }
      sessionStorage.setItem(storage, JSON.stringify(ticket))
      const op = await call(path, executionOperation, 'POST', ticket.body, {
        'x-csrf-token': s.csrfToken,
        'idempotency-key': ticket.key,
      })
      if (onAccepted) onAccepted(op.runId)
      else await router.push('/benchmarks/' + op.runId)
      sessionStorage.removeItem(storage)
      setRepeat(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка команды.')
      if (e instanceof ApiError && e.status < 500) {
        sessionStorage.removeItem(storage)
        setRepeat(false)
      } else setRepeat(true)
    } finally {
      guard.current = false
      setBusy(false)
    }
  }
  return (
    <>
      <button
        type="button"
        disabled={busy || (disabled && !repeat)}
        onClick={() => void submit()}
      >
        {repeat ? 'Повторить запрос · ' + label : label}
      </button>
      <ErrorBox message={error} />
    </>
  )
}
type Detail = z.infer<typeof executionDetail>
export function LiveExecution({ initial, s }: { initial: Detail; s: Session }) {
  const [data, setData] = useState(initial),
    [error, setError] = useState(''),
    [reason, setReason] = useState(
      'Остановить генерацию и сверить отправленные транзакции',
    ),
    [tick, setTick] = useState(0)
  const id = data.run.runId
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await call('benchmark-runs/' + id, executionDetail)
        if (!active) return
        setData(next)
        setError('')
        if (next.finishedAt) return
      } catch (e) {
        if (!active) return
        setError(e instanceof Error ? e.message : 'Ошибка чтения прогресса')
        if (e instanceof ApiError && e.status < 500) return
      }
      timer = setTimeout(poll, 1000)
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [id, data.finishedAt, tick])
  const p = data.progress,
    result = data.outcome
  return (
    <>
      <Link href="/benchmarks">Все прогоны</Link>
      <Heading title={data.run.scenario + ' · seed ' + data.run.seed} />
      <section className="panel form">
        <h2>Локальная симуляция · {lifecycle[data.run.lifecycle]}</h2>
        <dl className="bench-values">
          <dt>Идентификатор прогона</dt>
          <dd>{id}</dd>
          <dt>SHA-256 проверки</dt>
          <dd>{data.review.reviewSha256}</dd>
          <dt>Принят</dt>
          <dd>{date(data.run.createdAt)}</dd>
          {data.startedAt && (
            <>
              <dt>Начат</dt>
              <dd>{date(data.startedAt)}</dd>
            </>
          )}
          {data.finishedAt && (
            <>
              <dt>Завершён</dt>
              <dd>{date(data.finishedAt)}</dd>
            </>
          )}
          {data.rerunOf && (
            <>
              <dt>Повтор прогона</dt>
              <dd>
                <Link href={'/benchmarks/' + data.rerunOf}>{data.rerunOf}</Link>
              </dd>
            </>
          )}
          <dt>Бюджет на политику</dt>
          <dd>
            {BigInt(
              data.review.manifest.resources.totalBudgetWei,
            ).toLocaleString('ru-RU')}{' '}
            wei
          </dd>
        </dl>
        <BenchmarkManifest report={data.review} />
        {data.error && (
          <ErrorBox
            message={
              (data.finishedAt
                ? 'Причина остановки: '
                : 'Ошибка наблюдения: ') + data.error
            }
          />
        )}
        <ErrorBox message={error} />
        {error && (
          <button onClick={() => setTick((x) => x + 1)}>
            Обновить состояние
          </button>
        )}
      </section>
      <section className="panel form">
        <h2>Прогресс</h2>
        {p ? (
          <>
            <p>
              {phases[p.phase]} · {Math.floor(p.elapsedMs / 1000)} с · измерено{' '}
              {date(p.sampledAt)}
            </p>
            <p>
              Создано событий {p.offered} из{' '}
              {p.plannedOffers ?? data.review.workload.offered}
            </p>
            <details>
              <summary>Счётчики по политикам</summary>
              {p.policies.map((x) => (
                <p key={x.journal}>
                  <strong>{x.journal}</strong> · принято {x.accepted}, отказов{' '}
                  {x.refusalAttempts}, отправлено {x.dispatched}, включено{' '}
                  {x.included}, финализировано {x.finalized}, применено{' '}
                  {x.applied}
                </p>
              ))}
            </details>
          </>
        ) : (
          <p>Первый замер ещё не записан.</p>
        )}
        {!data.finishedAt && s.role !== 'viewer' && (
          <>
            <Field title="Причина остановки">
              <input
                required
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <RunCommand
              s={s}
              path={'benchmark-runs/' + id + '/stop'}
              body={{ reason }}
              identity={'stop/' + id}
              disabled={!reason.trim() || data.run.lifecycle === 'STOPPING'}
              label="Остановить прогон"
              onAccepted={() => setTick((x) => x + 1)}
            />
          </>
        )}
      </section>
      {result && (
        <section className="panel form">
          <h2>Результат симуляции</h2>
          <p>{completeness[result.completeness]}</p>
          {result.stop && (
            <p>
              Граница остановки · {result.stop.offered} событий, модельное время{' '}
              {result.stop.atMs} мс
            </p>
          )}
          <dl className="bench-values">
            <dt>SHA-256 результата</dt>
            <dd>{result.resultSha256}</dd>
          </dl>
          {data.artifacts.map((a) => (
            <div key={a.id}>
              <a href={a.downloadUrl} download>
                {a.kind === 'RESEARCH_BUNDLE'
                  ? a.requiresPayloadScope
                    ? 'Скачать ZIP с payload'
                    : 'Скачать ZIP исследования'
                  : 'Скачать результат JSON'}{' '}
                ({a.byteLength} байт)
              </a>
              {a.kind === 'RESEARCH_BUNDLE' && (
                <dl className="bench-values">
                  <dt>SHA-256 архива</dt>
                  <dd>{a.sha256}</dd>
                </dl>
              )}
            </div>
          ))}
          {result.policies.map((x) => (
            <details key={x.journal}>
              <summary>{x.journal}</summary>
              <p>
                {completeness[x.completeness]} · основной интервал:{' '}
                {x.steady.uniqueFinalized} финализировано из {x.steady.offered}.
                Пропущено сроков {x.steady.misses} из {x.steady.due}.
              </p>
              <p>
                Финализированный расход {x.finalizedWei} wei · предварительный{' '}
                {x.provisionalWei} wei · верхний резерв {x.upperReservedWei} wei
              </p>
            </details>
          ))}
        </section>
      )}
      {result && ['owner', 'operator', 'benchmark_runner'].includes(s.role) && (
        <BenchmarkExport id={id} s={s} refresh={() => setTick((n) => n + 1)} />
      )}
      {data.finishedAt && data.canRerun && (
        <section className="panel form">
          <RunCommand
            s={s}
            path="benchmark-runs"
            identity={'rerun/' + id}
            body={{
              ...data.selection,
              dryRun: false,
              reviewId: data.reviewId,
              reviewSha256: data.review.reviewSha256,
              rerunOf: id,
              reason: 'Повтор симуляции с проверенными параметрами',
            }}
            label="Повторить симуляцию"
          />
        </section>
      )}
    </>
  )
}
