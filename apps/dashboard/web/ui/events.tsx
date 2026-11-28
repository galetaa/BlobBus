import { useReaderNotifications } from './use-reader-notifications'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { EventCatalogue } from './event-catalogue'
import { EventContent } from './event-content'
import { PageControls, useEventPage } from './event-page'
import {
  readerEvent,
  signaturePage,
  occurrencePage,
} from '@blobbus/config/reader-view'
import { call, short, useRead } from './api'
import { Copy, ErrorBox, Field, Heading, Loading } from './shared'
export function EventSearch({inspectAttempts}:{inspectAttempts:boolean}) {
  const router = useRouter()
  return (
    <>
      <Heading title="События и восстановление" />
      <nav className="toolbar" aria-label="Разделы восстановления">
        <Link href="/events/lanes">Каталог lane</Link>
        <Link href="/events/publications">Архив и получение данных</Link>
        {inspectAttempts && <Link href="/events/attempts">Отправки</Link>}
      </nav>
      <EventCatalogue />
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
  const signatures = useEventPage(id, 'signatures', signaturePage)
  const occurrences = useEventPage(id, 'occurrences', occurrencePage)
  const recovering = useReaderNotifications(
    id,
    r.refreshMetadata,
    Boolean(r.error),
  )
  const e = r.data
  const shownSignatures = signatures.page?.items ?? e?.signatureEvidence ?? []
  const shownOccurrences = occurrences.page?.items ?? e?.occurrences ?? []
  return (
    <>
      <Link href="/events">Поиск событий</Link>
      <Heading title="Карточка события">
        <button onClick={r.refresh}>Обновить</button>
      </Heading>
      {recovering && (
        <p role="status">Данные обновляются после разрыва связи.</p>
      )}
      <section className="panel form">
        <h2>Event ID</h2>
        <Copy value={id} />
        <ErrorBox message={r.error} />
        {!e && !r.error && <Loading />}
        {e && (
          <>
            <Link href={'/events/lane/' + e.laneId}>
              Непрерывные позиции и конфликты lane
            </Link>
            <Link href={{ pathname: '/events', query: { laneId: e.laneId } }}>
              История событий этой lane
            </Link>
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
                ['Схема payload', e.schemaResult ?? 'Нет сведений'],
                [
                  'Полномочия производителя',
                  e.authorizationResult ?? 'Нет сведений',
                ],
                ...(e.reasonCodes.length
                  ? [['Причины результата проверки', e.reasonCodes.join(', ')]]
                  : []),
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
                ['Поток', e.metadata.streamId],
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
              {e.metadata.previousEventId !== '0x' + '0'.repeat(64) && (
                <Link href={'/events/' + e.metadata.previousEventId}>
                  Открыть предшественника
                </Link>
              )}
              <p>
                Сеть {e.metadata.chainId} · Эпоха {e.metadata.producerEpoch}
              </p>
              <p>
                Протокол {e.metadata.protocolVersion} · Тип события{' '}
                {e.metadata.eventType}
              </p>
              <p>
                Версия манифеста {e.manifestVersion} · Верификатор{' '}
                {e.verifierVersion} · Ревизия проверки {e.validationRevision}
              </p>
              <p>
                Время создания по часам производителя, мс Unix (недоверенное):{' '}
                {e.metadata.createdAtMs}
              </p>
              <p>
                Первое наблюдение reader:{' '}
                <time dateTime={e.firstSeenAt}>{e.firstSeenAt}</time>
              </p>
              <p>
                Обновление данных reader:{' '}
                <time dateTime={e.updatedAt}>{e.updatedAt}</time>
              </p>
            </details>
            <details>
              <summary>
                Результаты проверки подписей ({e.signatureEvidenceCount})
              </summary>
              {!shownSignatures.length && (
                <p>
                  {signatures.page
                    ? 'По фильтру подписей ничего не найдено.'
                    : 'Reader ещё не сохранил подписей.'}
                </p>
              )}
              {shownSignatures.map((s) => (
                <div key={s.signatureHash}>
                  <h3>{s.cryptoResult}</h3>
                  <Copy value={s.signatureHash} />
                </div>
              ))}
              {(e.signatureEvidenceTruncated || signatures.page) && (
                <PageControls state={signatures} label="Открыть все подписи" />
              )}
            </details>
          </>
        )}
      </section>
      {e && (
        <EventContent
          key={(signatures.page?.snapshot.id ?? '') + '/' + signatures.index}
          event={e}
          signatures={shownSignatures}
          allowed={canReadContent}
        />
      )}
      {e && (
        <section className="panel form">
          <h2>Включения в цепочку</h2>
          {!shownOccurrences.length && (
            <p>
              {occurrences.page
                ? 'По фильтру включений ничего не найдено.'
                : 'Reader ещё не обнаружил включений.'}
            </p>
          )}
          {shownOccurrences.map((o) => (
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
                  ['Индекс лога', o.logIndex],
                  ['Индекс записи', o.recordIndex],
                  ['Впервые обнаружено reader', o.observedAt],
                  ...(o.finalizedAt
                    ? [['Финальность подтверждена reader', o.finalizedAt]]
                    : []),
                  ['Плательщик', short(o.publisher)],
                ].map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              <h3>Хеш блока</h3>
              <Copy value={o.blockHash} />
              <h3>Транзакция</h3>
              <Copy value={o.transactionHash} />
              <Link href={'/events/publication/' + o.publicationId}>
                Свидетельство публикации
              </Link>
            </article>
          ))}
          {(e.occurrencesTruncated || occurrences.page) && (
            <PageControls state={occurrences} label="Открыть все включения" />
          )}
        </section>
      )}
    </>
  )
}
