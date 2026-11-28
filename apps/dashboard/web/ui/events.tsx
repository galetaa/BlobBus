import { useRouter } from 'next/router'
import Link from 'next/link'
import { EventContent } from './event-content'
import { readerEvent } from '@blobbus/config/reader-view'
import { call, date, short, useRead } from './api'
import { Copy, ErrorBox, Field, Heading, Loading } from './shared'
export function EventSearch() {
  const router = useRouter()
  return (
    <>
      <Heading title="События и восстановление" />
      {['event', 'checkpoint'].map((kind) => {
        const event = kind === 'event'
        return (
          <form
            key={kind}
            className="panel form"
            onSubmit={(e) => {
              e.preventDefault()
              const id = new FormData(e.currentTarget).get(kind + 'Id')
              void router.push(
                (event ? '/events/' : '/events/checkpoint/') + id,
              )
            }}
          >
            <h2>{event ? 'Найти событие' : 'Проверить полноту потока'}</h2>
            <Field title={event ? 'Event ID' : 'Checkpoint ID'}>
              <input
                name={kind + 'Id'}
                autoComplete="off"
                placeholder="0x и 64 шестнадцатеричных символа"
                pattern="0x[0-9a-f]{64}"
                required
              />
            </Field>
            <button className="primary">
              {event ? 'Открыть событие' : 'Проверить границу'}
            </button>
          </form>
        )
      })}
    </>
  )
}
export function EventDetail({
  id,
  canReadContent,
}: {
  id: string
  canReadContent: boolean
}) {
  const r = useRead(
    () => call('events/' + encodeURIComponent(id), readerEvent),
    id,
  )
  const e = r.data
  return (
    <>
      <Link href="/events">Поиск событий</Link>
      <Heading title="Карточка события">
        <button onClick={r.refresh}>Обновить</button>
      </Heading>
      <section className="panel form">
        <h2>Event ID</h2>
        <Copy value={id} />
        <ErrorBox message={r.error} />
        {!e && !r.error && <Loading />}
        {e && (
          <>
            <Link href={'/workspaces/' + id}>
              Заметки рабочего пространства
            </Link>
            <dl className="facts">
              {[
                ['Проверка reader', e.verification],
                [
                  'Готовность к доставке',
                  e.readyForDelivery ? 'Готово' : 'Ожидает',
                ],
                ['Последовательность', e.metadata.sequence],
                ['Класс обслуживания', e.metadata.serviceClass],
                ['Количество подписей', e.signatureEvidenceCount],
                ...(e.payloadBytes === undefined
                  ? []
                  : [['Размер payload, байт', e.payloadBytes]]),
                ['Причины ожидания', e.blockingReasons.join(', ') || 'Нет'],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <details>
              <summary>Подписанные поля и проверка</summary>
              {[
                ['Lane ID', e.laneId],
                ['Производитель', e.metadata.producer],
                ['Приложение', e.metadata.appId],
                ['Registry', e.metadata.registry],
                ['Предыдущее событие', e.metadata.previousEventId],
              ].map(([k, v]) => (
                <div key={k}>
                  <h3>{k}</h3>
                  <Copy value={v} />
                </div>
              ))}
              <p>
                Сеть {e.metadata.chainId} · Эпоха {e.metadata.producerEpoch}
              </p>
              <p>
                Версия проверки {e.validationRevision} · {date(e.updatedAt)}
              </p>
            </details>
          </>
        )}
      </section>
      {e && <EventContent event={e} allowed={canReadContent} />}
      {e && (
        <section className="panel form">
          <h2>Включения в цепочку</h2>
          {!e.occurrences.length && <p>Reader ещё не обнаружил включений.</p>}
          {e.occurrences.map((o) => (
            <article
              className="publication"
              key={o.publicationId + '/' + o.recordIndex}
            >
              <h3>
                Блок {o.blockNumber} · {o.transport}
              </h3>
              <dl className="facts">
                {[
                  ['Состояние цепочки', o.chainState],
                  ['Доступность', o.availability],
                  ['Индекс записи', o.recordIndex],
                  ['Плательщик', short(o.publisher)],
                ].map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              <h3>Транзакция</h3>
              <Copy value={o.transactionHash} />
            </article>
          ))}
          {e.occurrencesTruncated && <p>Показаны первые 20 включений.</p>}
        </section>
      )}
    </>
  )
}
