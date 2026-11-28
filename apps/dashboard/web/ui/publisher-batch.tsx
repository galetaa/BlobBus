import Link from 'next/link'
import { publisherBatch } from '@blobbus/config/policy-view'
import { call, useRead, type Session } from './api'
import { Copy, ErrorBox, Heading, Loading } from './shared'

export function PublisherBatch({ s, id }: { s: Session; id: string }) {
  const read = useRead(
    () => call('batches/' + encodeURIComponent(id), publisherBatch),
    s.userId + '/' + s.authRevision + '/' + id,
  )
  const batch = read.data
  const explorer = s.scopes.includes('events:read')
  return (
    <>
      <Heading title="Пакет событий">
        <Link href="/events/attempts">К списку отправок</Link>
      </Heading>
      <ErrorBox message={read.error} />
      {read.error && <button onClick={read.refresh}>Повторить чтение</button>}
      {!batch && !read.error && <Loading />}
      {batch && (
        <>
          <section className="panel">
            <dl className="dispatch-facts">
              <dt>Идентификатор пакета</dt>
              <dd>
                <Copy value={batch.batchId} />
              </dd>
              <dt>Хеш пакета</dt>
              <dd>
                <Copy value={batch.batchHash} />
              </dd>
              <dt>Локальная копия publisher</dt>
              <dd>{batch.availability}</dd>
              <dt>Проверка сохранённого пакета</dt>
              <dd>
                {batch.verificationPending
                  ? 'Ожидает проверки'
                  : batch.batchStatus}
              </dd>
              <dt>Транспорт</dt>
              <dd>{batch.transport}</dd>
              <dt>Размер, байт</dt>
              <dd>{batch.byteLength}</dd>
              <dt>Версия политики</dt>
              <dd>{batch.policyVersion}</dd>
              <dt>Собран</dt>
              <dd>{batch.createdAt}</dd>
            </dl>
          </section>
          <section className="panel">
            <h2>Записи пакета ({batch.messageCount})</h2>
            <ol start={0}>
              {batch.members.map((m) => (
                <li key={m.recordIndex}>
                  <Copy value={m.eventId} />
                  <p>
                    Позиция в потоке {m.sequence} · класс {m.serviceClass} ·{' '}
                    {m.selectionClass}
                    {m.recordResult && ' · ' + m.recordResult}
                  </p>
                  {explorer && (
                    <Link href={'/events/' + m.eventId}>Открыть событие</Link>
                  )}
                </li>
              ))}
            </ol>
          </section>
        </>
      )}
    </>
  )
}
