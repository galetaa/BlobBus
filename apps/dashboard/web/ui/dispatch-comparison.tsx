import { useState } from 'react'
import Link from 'next/link'
import {
  benchmarkDetail,
  benchmarkPage,
  type benchmarkPolicy,
} from '@blobbus/config/benchmark-view'
import type { z } from 'zod'
import { call, useRead } from './api'
import { ErrorBox, Loading } from './shared'

type Policy = z.infer<typeof benchmarkPolicy>
const format = (n: number | bigint) => n.toLocaleString('ru-RU')
function costGwei(wei: string) {
  const n = BigInt(wei),
    billion = 1000000000n
  const fraction = (n % billion).toString().padStart(9, '0').replace(/0+$/, '')
  return format(n / billion) + (fraction ? ',' + fraction : '')
}
const alternatives = {
  calldata_immediate_v1: 'Сразу, по одному событию',
  calldata_batched_v1: 'Пакетами в calldata',
  blob_full_timeout_v1: 'Blob по заполнению или таймеру',
} as const
function PolicyCard({
  p,
  title,
  accent,
  scale,
  base,
}: {
  p: Policy
  title: string
  accent?: boolean
  scale: bigint
  base: bigint
}) {
  const delivered = p.steady.uniqueFinalized,
    offered = p.steady.offered
  const cost = BigInt(p.finalizedWei)
  const tenths = base > 0n ? (cost * 1000n + base / 2n) / base : null
  const relative =
    tenths === null
      ? null
      : format(tenths / 10n) +
        (tenths % 10n ? ',' + (tenths % 10n).toString() : '')
  const ratio =
    scale === 0n ? 0 : Number((BigInt(p.finalizedWei) * 10000n) / scale)
  return (
    <article className={'policy-card' + (accent ? ' adaptive' : '')}>
      <h3>{title}</h3>
      <p>
        {relative === null
          ? 'Расход за весь прогон'
          : 'Комиссия за весь прогон'}
      </p>
      <strong className="cost-number">
        {relative === null
          ? costGwei(p.finalizedWei)
          : cost > 0n && tenths === 0n
            ? '< 0,1'
            : relative}{' '}
        <small>{relative === null ? 'Gwei' : 'усл. ед.'}</small>
      </strong>
      <progress
        aria-label={'Доля от большего расхода · ' + title}
        max={10000}
        value={ratio}
      />
      <dl>
        <div>
          <dt>Подтверждено сетью¹</dt>
          <dd>
            {format(delivered)} / {format(offered)}
          </dd>
        </div>
        <div>
          <dt>Пропущено сроков / наступило¹</dt>
          <dd>
            {format(p.steady.misses)} / {format(p.steady.due)}
          </dd>
        </div>
      </dl>
      {p.completeness !== 'COMPLETE' && (
        <p>
          {p.completeness === 'UNRESOLVED'
            ? 'Часть транзакций ещё не учтена окончательно.'
            : 'Измерение ограничено интервалом наблюдения.'}
        </p>
      )}
    </article>
  )
}
function Result({ id }: { id: string }) {
  const r = useRead(() => call('benchmark-runs/' + id, benchmarkDetail), id)
  const [baseline, setBaseline] = useState<keyof typeof alternatives>(
    'calldata_immediate_v1',
  )
  if (r.error) return <ErrorBox message={r.error} />
  if (!r.data) return <Loading />
  const a = r.data.report.policies.find((p) => p.preset === 'blobbus_v1'),
    b = r.data.report.policies.find((p) => p.preset === baseline)
  if (!a || !b) return <p>В этом прогоне нет пары выбранных политик.</p>
  const av = BigInt(a.finalizedWei),
    bv = BigInt(b.finalizedWei)
  return (
    <>
      <label className="demo-select">
        С чем сравнить BlobBus
        <select
          value={baseline}
          onChange={(e) =>
            setBaseline(e.target.value as keyof typeof alternatives)
          }
        >
          {Object.entries(alternatives).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <div className="demo-insight" role="status">
        <strong>
          {av === bv
            ? 'Подтверждённые расходы совпали.'
            : av < bv
              ? 'Для этого потока BlobBus потратил меньше на отправку.'
              : 'Для этого потока выбранный способ обошёлся дешевле.'}
        </strong>
        <p>
          Пропущено сроков у BlobBus — {format(a.steady.misses)} из{' '}
          {format(a.steady.due)}, у выбранного способа —{' '}
          {format(b.steady.misses)} из {format(b.steady.due)}.
        </p>
      </div>
      <div className="compare-pair">
        <PolicyCard
          p={b}
          title={alternatives[baseline]}
          base={bv}
          scale={av > bv ? av : bv}
        />
        <PolicyCard
          p={a}
          title="Планировщик BlobBus"
          accent
          base={bv}
          scale={av > bv ? av : bv}
        />
      </div>
      <p className="demo-finding">
        {bv > 0n
          ? 'За 100 единиц принят расход выбранного способа. Меньшее число означает меньшую комиссию.'
          : 'У выбранного способа нулевой подтверждённый расход. Показаны абсолютные суммы.'}
      </p>
      <p className="muted">
        ¹ Доставка и сроки измерены после прогрева. Комиссии посчитаны по всем
        финализированным транзакциям прогона.
      </p>
      <details className="demo-details">
        <summary>Точные комиссии в валюте сети</summary>
        <p>
          {alternatives[baseline]} · {costGwei(b.finalizedWei)} Gwei
        </p>
        <p>BlobBus · {costGwei(a.finalizedWei)} Gwei</p>
        <p>Gwei — миллиардная доля ETH, валюты Ethereum.</p>
      </details>
      <Link href={'/benchmarks/' + id}>
        Посмотреть все политики и исходные метрики →
      </Link>
    </>
  )
}
export function DispatchComparison() {
  const [cursor, setCursor] = useState('')
  const r = useRead(
    () =>
      call(
        'benchmark-runs' +
          (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
        benchmarkPage,
      ),
    cursor,
  )
  const refs = (r.data?.items ?? []).filter((row) => !('kind' in row))
  const [selected, setSelected] = useState('')
  const ref =
    refs.find((x) => x.runId === selected) ??
    refs.find((x) => x.scenario === 'W1-01' && x.seed === '1') ??
    refs[0]
  return (
    <section className="demo-sheet">
      <p className="demo-source">Сравнение на одной синтетической нагрузке</p>
      <h1>Сколько стоит доставить тот же поток событий?</h1>
      <p>
        Планировщик выбирает, когда отправить пакет и как записать его в
        Ethereum. Сравни расходы вместе с количеством доставленных событий и
        пропущенных сроков.
      </p>
      <ErrorBox message={r.error} />
      {!r.data && !r.error && <Loading />}
      {ref ? (
        <>
          <label className="demo-select">
            Контрольный прогон
            <select
              value={ref.runId}
              onChange={(e) => setSelected(e.target.value)}
            >
              {refs.map((x) => (
                <option key={x.runId} value={x.runId}>
                  {x.scenario} · seed {x.seed}
                </option>
              ))}
            </select>
          </label>
          <Result key={ref.runId} id={ref.runId} />
        </>
      ) : (
        r.data && (
          <p>
            На этой странице списка нет контрольной серии.{' '}
            <Link href="/benchmarks">Открыть Benchmark Lab</Link>
          </p>
        )
      )}
      {r.data && (cursor || r.data.nextCursor) && (
        <div className="demo-commands">
          {cursor && (
            <button onClick={() => setCursor('')}>В начало списка</button>
          )}
          {r.data.nextCursor && (
            <button onClick={() => setCursor(r.data!.nextCursor!)}>
              Следующие прогоны
            </button>
          )}
        </div>
      )}
    </section>
  )
}
