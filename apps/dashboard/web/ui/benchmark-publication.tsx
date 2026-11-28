import { useState } from 'react'
import type { z } from 'zod'
import type { publicationService } from '@blobbus/config/benchmark-analysis'
import { Field } from './shared'

type Service = z.infer<typeof publicationService>
const num = (n: number) => n.toLocaleString('ru-RU')
function percent(n: number, d: number) {
  return (n / d).toLocaleString('ru-RU', {
    style: 'percent',
    maximumFractionDigits: 3,
  })
}
export function PublicationPanel({
  data,
  retry,
}: {
  data: Service | undefined
  retry: () => void
}) {
  const [stage, setStage] = useState<'finalized' | 'rpcAccepted'>('finalized')
  const [producer, setProducer] = useState('')
  if (!data)
    return (
      <div>
        <p>
          Для измерения пакетов и обслуживания производителей требуются исходные
          журналы прогона.
        </p>
        <button onClick={retry}>Повторить чтение журналов</button>
      </div>
    )
  const b = data[stage].BLOB,
    calldata = data[stage].CALLDATA,
    l = data.layout
  const capacity = b.batches * l.abiCapacity,
    physical = b.batches * l.physicalBytes
  const actor =
    data.producers.find((p) => p.producer === producer) ?? data.producers[0]
  return (
    <section className="bench-analysis" aria-label="Публикации и производители">
      <h3>Заполнение blob за весь прогон</h3>
      <Field title="Стадия публикации">
        <select
          value={stage}
          onChange={(e) =>
            setStage(
              e.target.value === 'rpcAccepted' ? 'rpcAccepted' : 'finalized',
            )
          }
        >
          <option value="finalized">Финализировано</option>
          <option value="rpcAccepted">Принято RPC</option>
        </select>
      </Field>
      <p>
        Пакетов в модели: blob — {num(b.batches)}, calldata —{' '}
        {num(calldata.batches)}.
      </p>
      {b.batches ? (
        <>
          <dl className="bench-stats">
            <div>
              <dt>Заполнение ABI</dt>
              <dd>{percent(b.encodedBytes, capacity)}</dd>
            </div>
            <div>
              <dt>Payload в физическом объёме</dt>
              <dd>{percent(b.payloadBytes, physical)}</dd>
            </div>
            <div>
              <dt>Длина пакетов ABI, байт</dt>
              <dd>
                {num(b.encodedBytes)} / {num(capacity)}
              </dd>
            </div>
            <div>
              <dt>Payload, байт</dt>
              <dd>
                {num(b.payloadBytes)} / {num(physical)}
              </dd>
            </div>
            <div>
              <dt>Минимальный пакет, байт</dt>
              <dd>{num(b.minEncodedBytes!)}</dd>
            </div>
            <div>
              <dt>Максимальный пакет, байт</dt>
              <dd>{num(b.maxEncodedBytes!)}</dd>
            </div>
          </dl>
          <details>
            <summary>Из чего состоит физический объём blob</summary>
            <dl className="bench-stats">
              <div>
                <dt>Payload, байт</dt>
                <dd>{num(b.payloadBytes)}</dd>
              </div>
              <div>
                <dt>Метаданные ABI и подписи, байт</dt>
                <dd>{num(b.encodedBytes - b.payloadBytes)}</dd>
              </div>
              <div>
                <dt>Префиксы длины, байт</dt>
                <dd>{num(b.batches * l.frameBytes)}</dd>
              </div>
              <div>
                <dt>Заполнение логического кадра нулями, байт</dt>
                <dd>{num(capacity - b.encodedBytes)}</dd>
              </div>
              <div>
                <dt>Выравнивание полевых элементов, байт</dt>
                <dd>{num(b.batches * l.fieldPaddingBytes)}</dd>
              </div>
            </dl>
          </details>
        </>
      ) : (
        <p>На выбранной стадии нет blob-пакетов.</p>
      )}
      <h3>Обслуживание производителей за весь прогон</h3>
      {actor ? (
        <>
          <Field title="Производитель нагрузки">
            <select
              value={actor.producer}
              onChange={(e) => setProducer(e.target.value)}
            >
              {data.producers.map((p, i) => (
                <option key={p.producer} value={p.producer}>
                  {i + 1} · {p.producer}
                </option>
              ))}
            </select>
          </Field>
          <dl className="bench-stats">
            <div>
              <dt>Предложено событий</dt>
              <dd>{num(actor.offered)}</dd>
            </div>
            <div>
              <dt>Выбрано событий</dt>
              <dd>{num(actor.selected)}</dd>
            </div>
            <div>
              <dt>Выбрано планировщиком, байт записей</dt>
              <dd>{num(actor.selectedBytes)}</dd>
            </div>
            <div>
              <dt>В том числе EDF, байт</dt>
              <dd>{num(actor.edfBytes)}</dd>
            </div>
            <div>
              <dt>В том числе DRR, байт</dt>
              <dd>{num(actor.drrBytes)}</dd>
            </div>
            {actor.otherBytes > 0 && (
              <div>
                <dt>Выбрано без EDF/DRR, байт</dt>
                <dd>{num(actor.otherBytes)}</dd>
              </div>
            )}
            <div>
              <dt>Финализировано уникальных событий</dt>
              <dd>{num(actor.finalized)}</dd>
            </div>
            <div>
              <dt>Доставлено по финальности, байт записей</dt>
              <dd>{num(actor.finalizedBytes)}</dd>
            </div>
          </dl>
          <details>
            <summary>Режим выбора и подписанный класс</summary>
            <dl className="bench-stats">
              <div>
                <dt>DRR из резерва, байт</dt>
                <dd>
                  {actor.drrUnclassifiedBytes
                    ? 'Разбиение недоступно'
                    : num(actor.drrReservedBytes)}
                </dd>
              </div>
              <div>
                <dt>DRR из остатка, байт</dt>
                <dd>
                  {actor.drrUnclassifiedBytes
                    ? 'Разбиение недоступно'
                    : num(actor.drrRemainderBytes)}
                </dd>
              </div>
              {actor.drrUnclassifiedBytes > 0 && (
                <div>
                  <dt>DRR без отметки режима, байт</dt>
                  <dd>{num(actor.drrUnclassifiedBytes)}</dd>
                </div>
              )}
              {(['urgent', 'standard', 'bulk'] as const).map((k) => (
                <div key={k}>
                  <dt>{k} · выбрано / доставлено, байт</dt>
                  <dd>
                    {num(actor.selectedByClass[k])} /{' '}
                    {num(actor.finalizedByClass[k])}
                  </dd>
                </div>
              ))}
            </dl>
          </details>
          <p>
            Байты записей включают метаданные и подписи. Общий заголовок пакета
            учтён отдельно.
          </p>
        </>
      ) : (
        <p>В этом прогоне нет предложенных событий.</p>
      )}
    </section>
  )
}
