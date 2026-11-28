import { LiveExecution, lifecycle } from './benchmark-execution'
import { executionDetail } from '@blobbus/config/benchmark-review'
import { BenchmarkReview } from './benchmark-review'
import Link from 'next/link'
import { BenchmarkExport } from './benchmark-export'
import { useState } from 'react'
import { z } from 'zod'
import { benchmarkDetail, benchmarkPage } from '@blobbus/config/benchmark-view'
import { call, date, useRead, useWrite, type Session } from './api'
import { ErrorBox, Field, Heading, Loading } from './shared'

const runDetail = z.union([executionDetail, benchmarkDetail])
const state = {
  COMPLETE: 'Учёт завершён',
  CENSORED: 'Наблюдение ограничено',
  UNRESOLVED: 'Есть незавершённые транзакции',
}
const policy: Record<string, string> = {
  calldata_immediate_v1: 'B0 · Calldata по одному',
  calldata_batched_v1: 'B1 · Пакетный calldata',
  blob_full_timeout_v1: 'B2 · Blob по заполнению',
  bam_like_v1: 'B3 · BAM',
  auto_current_v1: 'B4 · Текущая цена',
  edf_drr_auto_v1: 'B5 · EDF/DRR',
  amfs_adapt_v1: 'B6 · AMFS',
  blobbus_v1: 'B7 · BlobBus',
}
const whole = (n: string | number) =>
  new Intl.NumberFormat('ru-RU').format(BigInt(n))
const received = z.object({ runIds: z.array(z.uuid()) })
export function BenchmarkList({ s }: { s: Session }) {
  const [cursor, setCursor] = useState(''),
    [notice, setNotice] = useState('')
  const read = useRead(
    () =>
      call(
        'benchmark-runs' +
          (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
        benchmarkPage,
      ),
    s.userId + cursor,
  )
  const writer = useWrite(s.csrfToken)
  return (
    <>
      <Heading title="Benchmark Lab" />
      {s.role !== 'viewer' && <BenchmarkReview s={s} />}
      <section className="panel form">
        <div className="paneltitle">
          <h2>Исследовательские прогоны</h2>
          {s.role === 'owner' && s.scopes.includes('benchmarks:import') && (
            <button
              disabled={writer.busy}
              onClick={() =>
                writer.run(
                  'benchmark-runs/reference-imports',
                  received,
                  'POST',
                  {},
                  (v) => {
                    setNotice('Отчётов в контрольной серии: ' + v.runIds.length)
                    setCursor('')
                    read.refresh()
                  },
                )
              }
            >
              {writer.uncertain
                ? 'Повторить импорт'
                : 'Импортировать контрольную серию'}
            </button>
          )}
        </div>
        <ErrorBox message={writer.error} />
        {notice && <p role="status">{notice}</p>}
        {read.error ? (
          <>
            <ErrorBox message={read.error} />
            <button
              onClick={() => {
                setCursor('')
                read.refresh()
              }}
            >
              Обновить список
            </button>
          </>
        ) : !read.data ? (
          <Loading />
        ) : !read.data.items.length ? (
          <p>В этом стенде пока нет сохранённых прогонов.</p>
        ) : (
          <>
            <ul className="bench-runs">
              {read.data.items.map((r) => (
                <li key={r.runId}>
                  <Link href={'/benchmarks/' + r.runId}>
                    {r.scenario} · seed {r.seed}
                  </Link>
                  <span>
                    Симуляция ·{' '}
                    {r.offered === null
                      ? 'ожидание первого замера'
                      : whole(r.offered) + ' событий'}
                  </span>
                  <span>
                    {'kind' in r
                      ? lifecycle[r.lifecycle]
                      : state[r.completeness]}
                  </span>
                </li>
              ))}
            </ul>
            <div className="listfoot">
              <small>Снимок списка · {date(read.data.snapshotAt)}</small>
              {cursor && (
                <button onClick={() => setCursor('')}>В начало</button>
              )}
              {read.data.nextCursor && (
                <button onClick={() => setCursor(read.data!.nextCursor!)}>
                  Далее
                </button>
              )}
            </div>
          </>
        )}
      </section>
    </>
  )
}
export function BenchmarkResult({ id, s }: { id: string; s: Session }) {
  const [selected, setSelected] = useState('blobbus_v1'),
    [phase, setPhase] = useState<'steady' | 'warmup'>('steady')
  const read = useRead(
    () => call('benchmark-runs/' + encodeURIComponent(id), runDetail),
    id,
  )
  const data = read.data
  if (!data)
    return (
      <>
        <Heading title="Результат прогона" />
        <Link href="/benchmarks">Все прогоны</Link>
        {read.error ? (
          <>
            <ErrorBox message={read.error} />
            <button onClick={read.refresh}>Повторить</button>
          </>
        ) : (
          <Loading />
        )}
      </>
    )
  if ('kind' in data) return <LiveExecution initial={data} s={s} />
  const { report, run } = data,
    detail =
      report.policies.find((p) => p.preset === selected) ?? report.policies[0]!,
    metrics = detail[phase]
  return (
    <>
      <Link href="/benchmarks">Все прогоны</Link>
      <Heading title={run.scenario + ' · seed ' + run.seed} />
      <section className="panel form">
        <h2>Симуляция Prague/Electra</h2>
        <p>Наблюдение завершено. Отчёт добавлен {date(run.createdAt)}.</p>
        <p>
          {state[run.completeness]} · {whole(run.unresolvedAttempts)} по всем
          политикам
        </p>
        <p>
          {whole(run.offered)} предложенных событий на политику. Горизонт
          наблюдения — {whole(run.horizonMs / 1000)} с.
        </p>
        <p>
          Содержание {run.content} · профиль комиссий {run.fee}
        </p>
      </section>
      <section className="panel bench-compare">
        <h2>Сравнение политик</h2>
        <Field title="Интервал наблюдения">
          <select
            value={phase}
            onChange={(e) =>
              setPhase(e.target.value === 'warmup' ? 'warmup' : 'steady')
            }
          >
            <option value="steady">Основной интервал</option>
            <option value="warmup">Прогрев</option>
          </select>
        </Field>
        <table className="bench-table">
          <caption>
            Доставка и условная задержка от приёма до ответа RPC
          </caption>
          <thead>
            <tr>
              <th scope="col">Политика</th>
              <th scope="col">Финализировано / предложено</th>
              <th scope="col">Пропущено / наступило сроков</th>
              <th scope="col">p95, мс</th>
            </tr>
          </thead>
          <tbody>
            {report.policies.map((p) => (
              <tr key={p.preset}>
                <th scope="row">{policy[p.preset]}</th>
                <td data-label="Финализировано / предложено">
                  {p[phase].offered ? (
                    <span className="bench-coverage">
                      {whole(p[phase].uniqueFinalized)} /{' '}
                      {whole(p[phase].offered)}
                      <meter
                        aria-hidden="true"
                        min={0}
                        max={p[phase].offered}
                        value={p[phase].uniqueFinalized}
                      />
                    </span>
                  ) : (
                    'Нет предложенных событий'
                  )}
                </td>
                <td data-label="Пропущено / наступило сроков">
                  {whole(p[phase].misses)} / {whole(p[phase].due)}
                </td>
                <td data-label="Условный p95, мс">
                  {p[phase].conditionalAcceptedToRpcP95Ms === null
                    ? 'Нет выборки'
                    : whole(p[phase].conditionalAcceptedToRpcP95Ms!)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="panel form">
        <h2>Учёт по политике</h2>
        <Field title="Политика">
          <select
            value={detail.preset}
            onChange={(e) => setSelected(e.target.value)}
          >
            {report.policies.map((p) => (
              <option key={p.preset} value={p.preset}>
                {policy[p.preset]}
              </option>
            ))}
          </select>
        </Field>
        <p>
          Принято {whole(metrics.accepted)} · отправлено{' '}
          {whole(metrics.dispatched)} · без подтверждённого применения к
          горизонту {whole(metrics.applicationCensored)}
        </p>
        <dl className="bench-values">
          <dt>Финализированный расход за весь прогон, wei</dt>
          <dd>{whole(detail.finalizedWei)}</dd>
          <dt>Предварительный расход, wei</dt>
          <dd>{whole(detail.provisionalWei)}</dd>
          <dt>Верхний резерв, wei</dt>
          <dd>{whole(detail.upperReservedWei)}</dd>
        </dl>
      </section>
      <section className="panel form">
        <h2>Происхождение и отчёт</h2>
        <dl className="bench-values">
          <dt>Приложение синтетической нагрузки</dt>
          <dd>{report.workloadAppId}</dd>
          <dt>Сеть синтетической нагрузки</dt>
          <dd>{report.workloadChainId}</dd>
          <dt>Бюджет каждой политики, wei</dt>
          <dd>{whole(report.manifest.resources.totalBudgetWei)}</dd>
          <dt>Версия модели</dt>
          <dd>{report.manifest.version}</dd>
          <dt>Ревизия симулятора</dt>
          <dd>{report.sourceCommit}</dd>
          <dt>SHA-256 исходного результата</dt>
          <dd>{report.resultSha256}</dd>
        </dl>
        {data.artifacts.map((a) => (
          <div key={a.id}>
            <a href={a.downloadUrl} download>
              {a.kind === 'RESEARCH_BUNDLE'
                ? a.requiresPayloadScope
                  ? 'Скачать ZIP с содержимым событий'
                  : 'Скачать исследовательский ZIP'
                : 'Скачать агрегаты JSON'}{' '}
              ({whole(a.byteLength)} байт)
            </a>
            {a.kind === 'RESEARCH_BUNDLE' && (
              <dl className="bench-values">
                <dt>SHA-256 архива</dt>
                <dd>{a.sha256}</dd>
              </dl>
            )}
          </div>
        ))}
      </section>
      {['owner', 'operator', 'benchmark_runner'].includes(s.role) && (
        <BenchmarkExport id={id} s={s} refresh={read.refresh} />
      )}
    </>
  )
}
