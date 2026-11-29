import Link from 'next/link'
import { MethodArrow } from './method-icons'
import { useState } from 'react'
import type { z } from 'zod'
import { benchmarkPage } from '@blobbus/config/benchmark-view'
import { benchmarkAnalysis } from '@blobbus/config/benchmark-analysis'
import { call, date, useRead, type Session } from './api'
import { ErrorBox, Field, Loading, SnapshotStatus } from './shared'
import { formatHundredths, formatInteger as number, methodComparison, relativeCostWidth } from './method-metrics'

type Policy = z.infer<typeof benchmarkAnalysis>['policies'][number]
const labels: Record<string, string> = {
  calldata_immediate_v1: 'B0 · Calldata по одному',
  calldata_batched_v1: 'B1 · Пакетный Calldata',
  blob_full_timeout_v1: 'B2 · Blob по заполнению',
  bam_like_v1: 'B3 · BAM-подобный',
  auto_current_v1: 'B4 · Текущая цена',
  edf_drr_auto_v1: 'B5 · EDF / DRR',
  amfs_adapt_v1: 'B6 · AMFS',
  blobbus_v1: 'B7 · BlobBus',
}
function cost(p: Policy) { return BigInt(p.finalizedWei) }

export function MethodEvidence({ s }: { s: Session }) {
  const runs = useRead(() => call('benchmark-runs', benchmarkPage), s.userId + '/' + s.authRevision)
  const [choice, setChoice] = useState('')
  const completed = runs.data?.items.filter((r) => r.lifecycle === 'COMPLETED') ?? []
  const run = completed.find((r) => r.runId === choice) ?? completed[0]
  const analysis = useRead(
    () => run ? call('benchmark-runs/' + run.runId + '/analysis', benchmarkAnalysis) : Promise.resolve(null),
    s.userId + '/' + s.authRevision + '/' + (run?.runId ?? ''),
  )
  return (
    <section className="method-evidence" aria-labelledby="method-evidence-title">
      <div className="method-section-top">
        <div><p className="method-eyebrow">Проверяемый результат</p><h2 id="method-evidence-title">Что меняет метод на одинаковом входе</h2></div>
        <Link className="method-text-link" href="/benchmarks">Открыть Benchmark Lab <MethodArrow direction="up-right" /></Link>
      </div>
      <p className="method-intro">Выберите сохранённый прогон и контрольную политику. Стоимость рассматривается вместе с доставкой и задержкой; эффект зависит от нагрузки и комиссий.</p>
      <p className="method-source-note"><Link href="/benchmarks/research">Сценарии W6/W7 и абляции метода <MethodArrow direction="right" /></Link></p>
      <SnapshotStatus lastSuccessAt={runs.lastSuccessAt} stale={runs.stale} />
      <ErrorBox message={runs.error} />
      {runs.error && <button onClick={runs.refresh}>Повторить чтение прогонов</button>}
      {!runs.data && !runs.error && <Loading />}
      {runs.data && !completed.length && (
        <div className="method-no-evidence">
          <div className="method-empty-orbit" aria-hidden="true">B7</div>
          <div><h3>Первое сравнение начинается с прогона</h3><p>Завершённых результатов в доступном снимке пока нет. Запустите сравнение политик в Benchmark Lab — здесь появятся измеренные стоимость, охват и задержка.</p><Link href="/benchmarks">Подготовить исследование <MethodArrow direction="right" /></Link></div>
        </div>
      )}
      {run && (
        <>
          <div className="method-run-controls">
            <Field title="Сохранённый прогон"><select value={run.runId} onChange={(e) => setChoice(e.target.value)}>{completed.map((r) => <option key={r.runId} value={r.runId}>{r.scenario} · seed {r.seed} · {r.fee} · {date(r.createdAt)}</option>)}</select></Field>
            <div><span className="method-chip simulation">Модельные данные</span><p>Источник: {run.source}. Один seed, без заявления о выигрыше на mainnet.</p></div>
          </div>
          <ErrorBox message={analysis.error} />
          {analysis.error && <button onClick={analysis.refresh}>Повторить чтение результата</button>}
          {!analysis.data && !analysis.error && <Loading />}
          {analysis.data && <RunComparison key={run.runId} runId={run.runId} policies={analysis.data.policies} />}
          <p className="method-source-note">Снимок списка: {date(runs.data!.snapshotAt)}. <Link href={'/benchmarks/' + run.runId}>Методика, полный учёт и экспорт результата</Link></p>
        </>
      )}
    </section>
  )
}

function RunComparison({ runId, policies }: { runId: string; policies: Policy[] }) {
  const [selected, setSelected] = useState('calldata_immediate_v1')
  const ours = policies.filter((p) => p.preset === 'blobbus_v1')
  const controls = policies.filter((p) => p.preset !== 'blobbus_v1')
  const baseline = controls.find((p) => p.journal === selected) ?? controls[0]
  if (ours.length !== 1 || !baseline) return <div className="method-no-evidence"><div><h3>Для прямого сравнения нужна пара</h3><p>В этом результате нет однозначной пары BlobBus и контрольной политики. Сравните доступные конфигурации в подробном результате или запустите парный прогон.</p><Link href={'/benchmarks/' + runId}>Открыть доступные конфигурации</Link></div></div>
  const method = ours[0]!
  const { comparable, differenceWei: difference, absoluteHundredths } = methodComparison(method, baseline)
  const positive = difference >= 0n
  const maximum = policies.reduce((m, p) => cost(p) > m ? cost(p) : m, 0n)
  const summary = !comparable
    ? 'Охват важнее одного процента'
    : absoluteHundredths === null ? 'Расход контроля — 0 wei'
    : difference === 0n ? 'Расход одинаковый'
      : absoluteHundredths === 0n ? 'Расход ' + (positive ? 'ниже' : 'выше') + ' менее чем на 0,01%'
      : 'Расход ' + (positive ? 'ниже' : 'выше') + ' на ' + formatHundredths(absoluteHundredths) + '%'
  const transport = method.publication?.finalized
  return (
    <>
      <div className="method-control-select"><Field title="С чем сравнить BlobBus"><select value={baseline.journal} onChange={(e) => setSelected(e.target.value)}>{controls.map((p) => <option key={p.journal} value={p.journal}>{labels[p.preset] ?? p.preset}{p.journal !== p.preset ? ' · ' + p.journal : ''}</option>)}</select></Field></div>
      <div className="method-result-grid">
        <div className={'method-verdict ' + (comparable && !positive ? 'higher-cost' : '')}>
          <span className="method-code">B7 / BLOB BUS</span>
          <h3>{summary}</h3>
          <p>{comparable ? 'В этом модельном прогоне обе политики финализировали весь предложенный набор. Расход за весь прогон, с учётом завершённых транзакций.' : 'Есть неполный охват или незавершённый финансовый учёт. Процент экономии не вычисляется; сравните пропуски, остаток очереди и цензурирование.'}</p>
          <div className="method-verdict-cost"><strong>{number(method.finalizedWei)}</strong><span>wei · финализированный расход B7</span></div>
        </div>
        <div className="method-costs">
          <p className="method-eyebrow">Расход по всем конфигурациям · wei</p>
          {policies.map((p) => (
            <div className={'method-cost-row ' + (p.preset === 'blobbus_v1' ? 'ours' : '')} key={p.journal}>
              <div><span>{labels[p.preset] ?? p.preset}{p.journal !== p.preset && <small>{p.journal}</small>}</span><strong>{number(p.finalizedWei)}</strong></div>
              <div className="method-cost-track" aria-hidden="true"><span style={{ width: relativeCostWidth(cost(p), maximum) + '%' }} /></div>
            </div>
          ))}
          <small>Каждая полоса показывает только финализированный расход. Незавершённые расходы и резервы — в полном результате.</small>
        </div>
      </div>
      <table className="method-quality-table">
        <caption>Проверка компромисса · основной интервал</caption>
        <thead><tr><th scope="col">Что сравниваем</th><th scope="col">{labels[baseline.preset]}</th><th scope="col">B7 · BlobBus</th></tr></thead>
        <tbody>
          <tr><th scope="row">Финализировано / предложено</th><td>{number(baseline.steady.uniqueFinalized)} / {number(baseline.steady.offered)}</td><td>{number(method.steady.uniqueFinalized)} / {number(method.steady.offered)}</td></tr>
          <tr><th scope="row">Пропущено / наступило сроков</th><td>{number(baseline.steady.misses)} / {number(baseline.steady.due)}</td><td>{number(method.steady.misses)} / {number(method.steady.due)}</td></tr>
          <tr><th scope="row">Условный p95 до RPC, мс</th><td>{baseline.steady.conditionalAcceptedToRpcP95Ms === null ? 'Нет выборки' : number(baseline.steady.conditionalAcceptedToRpcP95Ms)}</td><td>{method.steady.conditionalAcceptedToRpcP95Ms === null ? 'Нет выборки' : number(method.steady.conditionalAcceptedToRpcP95Ms)}</td></tr>
          <tr><th scope="row">Без подтверждённого применения</th><td>{number(baseline.steady.applicationCensored)}</td><td>{number(method.steady.applicationCensored)}</td></tr>
        </tbody>
      </table>
      {transport && <div className="method-transport-result"><div><span className="method-code">B7 / ТРАНСПОРТЫ</span><h3>Как был опубликован поток</h3></div><p><strong>{number(transport.BLOB.batches)}</strong> Blob-пакетов</p><p><strong>{number(transport.CALLDATA.batches)}</strong> Calldata-пакетов</p><small>Финализированные публикации за весь модельный прогон.</small></div>}
    </>
  )
}
