import { PolicyComparison } from './benchmark-comparison'
import { LiveExecution, lifecycle } from './benchmark-execution'
import { executionDetail } from '@blobbus/config/benchmark-review'
import { BenchmarkReview } from './benchmark-review'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { BenchmarkModes, NetworkBenchmarks, type BenchmarkMode } from './benchmark-network'
import { BenchmarkExport } from './benchmark-export'
import { useState } from 'react'
import { z } from 'zod'
import { benchmarkDetail, benchmarkPage } from '@blobbus/config/benchmark-view'
import { call, date, useRead, useWrite, type Session } from './api'
import { ErrorBox, Heading, Loading } from './shared'
import { MethodEvidence } from './method-evidence'

const runDetail = z.union([executionDetail, benchmarkDetail])
const state = {
  COMPLETE: 'Учёт завершён',
  CENSORED: 'Наблюдение ограничено',
  UNRESOLVED: 'Есть незавершённые транзакции',
}
const whole = (n: string | number) =>
  new Intl.NumberFormat('ru-RU').format(BigInt(n))
const received = z.object({ runIds: z.array(z.uuid()) })
export function BenchmarkList({ s }: { s: Session }) {
  const router = useRouter()
  const mode: BenchmarkMode = router.query.source === 'LOCAL_EL_CL' || router.query.source === 'TESTNET' ? router.query.source : 'SIMULATION'
  const [cursor, setCursor] = useState(''),
    [notice, setNotice] = useState('')
  const read = useRead(
    () => mode === 'SIMULATION' ?
      call(
        'benchmark-runs' +
          (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
        benchmarkPage,
      ) : Promise.resolve(null),
    s.userId + '/' + s.authRevision + '/' + mode + cursor,
  )
  const writer = useWrite(s.csrfToken)
  return (
    <>
      <Heading title="Исследования" />
      <p className="page-intro">Сравните способы доставки на одной нагрузке и проверьте поведение при отказах.</p>
      <section className="experiment-entry">
        <div><h2>Новый эксперимент</h2><p>Выберите сценарий, сравните политики или измените один механизм BlobBus.</p></div>
        <Link className="primary" href="/benchmarks/research">Подготовить эксперимент</Link>
      </section>
      <BenchmarkModes mode={mode} choose={(source) => { void router.replace({ pathname: '/benchmarks', query: source === 'SIMULATION' ? {} : { source } }, undefined, { shallow: true }) }} />
      {mode === 'SIMULATION' ? <>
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
          <p>Сохранённых прогонов пока нет. Подготовьте первый эксперимент выше.</p>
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
      {!!read.data?.items.length && <MethodEvidence s={s} />}
      </> : <NetworkBenchmarks key={mode} s={s} source={mode} />}
    </>
  )
}
export function BenchmarkResult({ id, s }: { id: string; s: Session }) {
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
  const { report, run } = data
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
      <PolicyComparison id={id} policies={report.policies} />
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
