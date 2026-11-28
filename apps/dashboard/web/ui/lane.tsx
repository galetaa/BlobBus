import { useReaderNotifications } from './use-reader-notifications'
import Link from 'next/link'
import { readerLane } from '@blobbus/config/reader-view'
import { call, useRead } from './api'
import { Copy, ErrorBox, Heading, Loading } from './shared'

export function LaneDetail({
  id,
  showCursors,
}: {
  id: string
  showCursors: boolean
}) {
  const result = useRead(
    () => call('lanes/' + encodeURIComponent(id), readerLane),
    id,
  )
  const recovering = useReaderNotifications(
    id,
    result.refreshMetadata,
    Boolean(result.error),
  )
  const lane = result.data
  return (
    <>
      <Link href="/events/lanes">Каталог lane</Link>
      <Link href={{ pathname: '/events', query: { laneId: id } }}>
        История событий этой lane
      </Link>
      <Heading title="Состояние lane">
        <button onClick={result.refresh}>Обновить</button>
      </Heading>
      {recovering && (
        <p role="status">Данные обновляются после разрыва связи.</p>
      )}
      <ErrorBox message={result.error} />
      {!lane && !result.error && <Loading />}
      {lane && (
        <>
          <section className="panel form">
            <h2>Непрерывные позиции reader</h2>
            {lane.readerHalted && (
              <p role="status">
                Reader остановлен. Показана последняя сохранённая оценка.
              </p>
            )}
            {lane.projection.state === 'PENDING' ? (
              <p role="status">Reader пересчитывает непрерывные позиции.</p>
            ) : (
              <dl className="facts">
                {(
                  [
                    ['Наблюдаемая позиция', lane.projection.observed],
                    ['Финализированная позиция', lane.projection.finalized],
                  ] as const
                ).map(([label, head]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      {head.eventId ? (
                        <Link href={'/events/' + head.eventId}>
                          {head.sequence}
                        </Link>
                      ) : (
                        head.sequence
                      )}
                    </dd>
                  </div>
                ))}
                <div>
                  <dt>Первый пропуск</dt>
                  <dd>{lane.projection.firstGap ?? 'Не обнаружен'}</dd>
                </div>
              </dl>
            )}
            <h3>Подтверждённая контрольная точка</h3>
            {lane.latestSatisfiedCheckpoint ? (
              <Link
                href={
                  '/events/checkpoint/' +
                  lane.latestSatisfiedCheckpoint.checkpointId
                }
              >
                Полнота подтверждена до позиции{' '}
                {lane.latestSatisfiedCheckpoint.lastSequence}
              </Link>
            ) : (
              <p>Подтверждённой контрольной точки пока нет.</p>
            )}
            <details>
              <summary>Идентификаторы lane</summary>
              <dl className="facts">
                {Object.entries({
                  'Lane ID': id,
                  Сеть: lane.laneKey.chainId,
                  Registry: lane.laneKey.registry,
                  Приложение: lane.laneKey.appId,
                  Поток: lane.laneKey.streamId,
                  Производитель: lane.laneKey.producer,
                  Эпоха: lane.laneKey.producerEpoch,
                }).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <Copy value={value} />
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
          </section>
          <section className="panel form">
            <h2>Конфликты подписанных событий</h2>
            {lane.conflictAt ? (
              <p>Первая спорная позиция {lane.conflictAt}</p>
            ) : (
              <p>Конфликтов событий не обнаружено.</p>
            )}
            {lane.conflicts.map((c) => (
              <article className="publication" key={c.conflictId}>
                <h3>
                  {c.kind === 'SAME_POSITION'
                    ? 'Разные события на одной позиции'
                    : 'Несовпадение предшественника'}
                </h3>
                <p>Позиция {c.sequence}</p>
                <details>
                  <summary>Свидетельства конфликта</summary>
                  <Copy value={c.conflictId} />
                  {c.candidates.map((v) => (
                    <dl className="facts" key={v.eventId}>
                      <div>
                        <dt>Событие на позиции {v.sequence}</dt>
                        <dd>
                          <Link
                            className="hash-link"
                            href={'/events/' + v.eventId}
                          >
                            {v.eventId}
                          </Link>
                        </dd>
                      </div>
                      <div>
                        <dt>Хеш подписи</dt>
                        <dd>
                          <Copy value={v.signatureHash} />
                        </dd>
                      </div>
                    </dl>
                  ))}
                </details>
              </article>
            ))}
            {lane.conflictsTruncated && (
              <p>Показаны первые 20 доступных конфликтов.</p>
            )}
          </section>
          {showCursors && (
            <section className="panel form">
              <h2>Подтверждения подписок у reader</h2>
              {!lane.subscriptionCursors.length && (
                <p>Доступных подтверждений подписок пока нет.</p>
              )}
              {lane.subscriptionCursors.map((c) => (
                <dl className="facts" key={c.subscriptionId}>
                  <div>
                    <dt>Подписка</dt>
                    <dd>
                      <Copy value={c.subscriptionId} />
                      <Link href={'/deliveries/' + c.subscriptionId}>
                        Открыть DLQ подписки
                      </Link>
                    </dd>
                  </div>
                  <div>
                    <dt>Последняя позиция с ACK</dt>
                    <dd>{c.lastAckedSequence}</dd>
                  </div>
                </dl>
              ))}
              {lane.subscriptionCursorsTruncated && (
                <p>Показаны первые 20 доступных курсоров.</p>
              )}
            </section>
          )}
        </>
      )}
    </>
  )
}
