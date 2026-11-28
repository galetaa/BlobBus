import { useState } from 'react'
import type { z } from 'zod'
import type { benchmarkPolicy } from '@blobbus/config/benchmark-view'
import { Field } from './shared'
import { LatencyAnalysis } from './benchmark-latency'
type Policy = z.infer<typeof benchmarkPolicy> & { journal?: string }
const whole = (n: number | string) => BigInt(n).toLocaleString('ru-RU')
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
const key = (p: Policy) => p.journal ?? p.preset
function label(p: Policy) {
  return key(p) === p.preset
    ? policy[p.preset]
    : policy[p.preset] + ' · ' + p.journal
}
export function PolicyComparison({
  id,
  policies,
}: {
  id: string
  policies: Policy[]
}) {
  const [selected, setSelected] = useState('blobbus_v1'),
    [phase, setPhase] = useState<'steady' | 'warmup'>('steady')
  const detail = policies.find((p) => key(p) === selected) ?? policies[0]!
  const metrics = detail[phase]
  return (
    <>
      <section className="panel bench-compare">
        <h2>Сравнение политик</h2>
        <p>
          Локальная симуляция · один seed. Для доверительного интервала нужны
          независимые повторы.
        </p>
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
            {policies.map((p) => (
              <tr key={key(p)}>
                <th scope="row">{label(p)}</th>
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
        <p>Локальная симуляция</p>
        <Field title="Политика">
          <select
            value={key(detail)}
            onChange={(e) => setSelected(e.target.value)}
          >
            {policies.map((p) => (
              <option key={key(p)} value={key(p)}>
                {label(p)}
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
        <p>
          Транзакции без включения: {whole(detail.unmined)} · включены и ожидают
          финальности: {whole(detail.provisional)}.
        </p>
        <LatencyAnalysis id={id} phase={phase} journal={key(detail)} />
      </section>
    </>
  )
}
