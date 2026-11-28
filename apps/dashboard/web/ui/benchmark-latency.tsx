import { PublicationPanel } from './benchmark-publication'
import { useState } from 'react'
import { benchmarkAnalysis } from '@blobbus/config/benchmark-analysis'
import { call, useRead } from './api'
import { ErrorBox, Field, Loading } from './shared'

const stages = {
  outboxToAdmission: 'Outbox → приём',
  outboxToRpc: 'Outbox → отправка в RPC',
  acceptedToRpc: 'Приём → отправка в RPC',
  rpcToInclusion: 'Отправка в RPC → включение',
  inclusionToFinality: 'Включение → финальность',
  outboxToApplication: 'Outbox → применение',
}
const reasons = {
  PREDECESSOR_UNKNOWN: 'Предшественник неизвестен',
  GLOBAL_BACKLOG_FULL: 'Общая очередь заполнена',
  PRODUCER_BACKLOG_FULL: 'Очередь производителя заполнена',
  URGENT_QUOTA_EXCEEDED: 'Исчерпана квота срочных событий',
}
const ranks = [
  ['min', 'Минимум'],
  ['p50', 'Медиана'],
  ['p90', 'p90'],
  ['p95', 'p95'],
  ['p99', 'p99'],
  ['max', 'Максимум'],
] as const
const number = (n: number) => n.toLocaleString('ru-RU')
function unitCost(wei: string, units: number, settled: boolean) {
  if (units === 0) return 'Не определено при нулевом знаменателе'
  if (!settled) return 'Ожидает финальности транзакций'
  const denominator = BigInt(units)
  const scaled = (BigInt(wei) * 1000n + denominator / 2n) / denominator
  const fraction = (scaled % 1000n)
    .toString()
    .padStart(3, '0')
    .replace(/0+$/, '')
  return (
    (scaled / 1000n).toLocaleString('ru-RU') + (fraction ? ',' + fraction : '')
  )
}
export function LatencyAnalysis({
  id,
  phase,
  journal,
}: {
  id: string
  phase: 'steady' | 'warmup'
  journal: string
}) {
  const read = useRead(
    () => call('benchmark-runs/' + id + '/analysis', benchmarkAnalysis),
    id,
  )
  const [stage, setStage] = useState<keyof typeof stages>('acceptedToRpc')
  const policy = read.data?.policies.find((p) => p.journal === journal)
  if (!policy)
    return read.error || read.data ? (
      <>
        <ErrorBox
          message={
            read.error || 'Измерения выбранной конфигурации отсутствуют.'
          }
        />
        <button onClick={read.refresh}>Повторить получение измерений</button>
      </>
    ) : (
      <Loading />
    )
  const observation = policy[phase],
    sample = observation.conditionalLatencyMs[stage]
  const events = policy.warmup.uniqueFinalized + policy.steady.uniqueFinalized
  const bytes =
    policy.warmup.uniqueFinalizedPayloadBytes +
    policy.steady.uniqueFinalizedPayloadBytes
  const settled =
    policy.financialStatus === 'SETTLED' &&
    policy.unmined === 0 &&
    policy.provisional === 0
  return (
    <section className="bench-analysis" aria-label="Измерения политики">
      <h3>Удельный расход в модели за весь прогон</h3>
      <p>
        Финализировано уникальных событий: {number(events)}. Объём их payload:{' '}
        {number(bytes)} байт.
      </p>
      <dl className="bench-stats">
        <div>
          <dt>Wei на событие</dt>
          <dd title={policy.finalizedWei + ' / ' + events}>
            {unitCost(policy.finalizedWei, events, settled)}
          </dd>
        </div>
        <div>
          <dt>Wei на байт payload</dt>
          <dd title={policy.finalizedWei + ' / ' + bytes}>
            {unitCost(policy.finalizedWei, bytes, settled)}
          </dd>
        </div>
      </dl>
      <h3>Задержки на наблюдаемых событиях</h3>
      <Field title="Измеряемый этап">
        <select
          value={stage}
          onChange={(e) => setStage(e.target.value as keyof typeof stages)}
        >
          {Object.entries(stages).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <p>
        Измерений: {number(sample.count)}. Предложено в интервале:{' '}
        {number(observation.offered)}.
      </p>
      {sample.count ? (
        <>
          <dl className="bench-stats bench-quantiles">
            {ranks.map(([key, label]) => (
              <div key={key}>
                <dt>{label}, мс</dt>
                <dd>{number(sample[key]!)}</dd>
              </div>
            ))}
          </dl>
          <p>
            {sample.p99Unstable
              ? 'Оценка p99 нестабильна при выборке менее 10 000 наблюдений. '
              : ''}
            Наблюдений от ранга p99 до максимума:{' '}
            {number(sample.observationsAtOrAboveP99Rank)}.
          </p>
        </>
      ) : (
        <p>Нет наблюдений с обеими отметками времени.</p>
      )}
      <h3>Очередь выбранного интервала на границе наблюдения</h3>
      <dl className="bench-stats">
        <div>
          <dt>Ожидают финальности из принятых</dt>
          <dd>{number(observation.backlog)}</dd>
        </div>
        <div>
          <dt>Объём очереди, байт</dt>
          <dd>{number(observation.backlogBytes)}</dd>
        </div>
        <div>
          <dt>Возраст старейшего события, мс</dt>
          <dd>
            {observation.oldestBacklogAgeMs === null
              ? 'Очередь пуста'
              : number(observation.oldestBacklogAgeMs)}
          </dd>
        </div>
        <div>
          <dt>Остались без приёма</dt>
          <dd>{number(observation.unaccepted)}</dd>
        </div>
        <div>
          <dt>Приняты без отправки в RPC</dt>
          <dd>{number(observation.dispatchCensored)}</dd>
        </div>
        <div>
          <dt>Повторных попыток приёма</dt>
          <dd>{number(observation.retries)}</dd>
        </div>
      </dl>
      <h3>Отказы в приёме за весь прогон</h3>
      {Object.entries(policy.refusals).length ? (
        <dl className="bench-stats">
          {Object.entries(policy.refusals).map(([key, n]) => (
            <div key={key}>
              <dt>{reasons[key as keyof typeof reasons]}</dt>
              <dd>{number(n)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>Отказов не зарегистрировано.</p>
      )}
      <PublicationPanel data={policy.publication} retry={read.refresh} />
    </section>
  )
}
