import { useReaderNotifications } from './use-reader-notifications'
import Link from 'next/link'
import { readerCheckpoint } from '@blobbus/config/reader-view'
import { call, useRead } from './api'
import { Copy, ErrorBox, Heading, Loading } from './shared'

const status = {
  OBSERVED: 'Ожидает финальности',
  FINALIZED_UNRESOLVED: 'Подписанная граница ещё не подтверждена',
  SATISFIED: 'Полнота подтверждена до подписанной позиции',
  CONFLICT: 'Обнаружено противоречие',
  ORPHANED: 'Включение выбыло из канонической цепочки',
}
export function CheckpointDetail({ id }: { id: string }) {
  const r = useRead(
      () => call('checkpoints/' + encodeURIComponent(id), readerCheckpoint),
      id,
    ),
    cp = r.data
  const recovering = useReaderNotifications(
    id,
    r.refreshMetadata,
    Boolean(r.error),
  )
  return (
    <>
      <Link href="/events">Поиск событий и контрольных точек</Link>
      <Heading title="Полнота потока">
        <button onClick={r.refresh}>Обновить</button>
      </Heading>
      {recovering && (
        <p role="status">Данные обновляются после разрыва связи.</p>
      )}
      <section className="panel form">
        <h2>Контрольная точка</h2>
        <Copy value={id} />
        <ErrorBox message={r.error} />
        {!cp && !r.error && <Loading />}
        {cp && (
          <>
            <h3>{status[cp.evidenceState]}</h3>
            <dl className="facts">
              {[
                ['Подписанная позиция', cp.statement.lastSequence],
                ['Проверено непрерывно до', cp.verifiedThroughSequence],
                ['Авторизация производителя', cp.authorization],
                ['Состояние цепочки', cp.chainState],
                ['Основание', cp.reasonCodes.join(', ')],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <h3>Пропуски среди полученных позиций</h3>
            {cp.missingPositionRanges.length ? (
              <ul>
                {cp.missingPositionRanges.map((g) => (
                  <li key={g.firstSequence}>
                    С {g.firstSequence} по {g.lastSequence}
                  </li>
                ))}
              </ul>
            ) : (
              <p>Пропуски позиций не обнаружены.</p>
            )}
            {cp.missingPositionRangesTruncated && (
              <p>Показаны первые 20 диапазонов.</p>
            )}
            <details>
              <summary>Подписанное утверждение</summary>
              {[
                ['Lane ID', cp.laneId],
                ['Производитель', cp.statement.producer],
                ['Эпоха', cp.statement.producerEpoch],
                ['Поток', cp.statement.streamId],
                ['Последний Event ID', cp.statement.lastEventId],
                ['Подписано в Unix ms', cp.statement.issuedAtMs],
                ['Chain ID', cp.statement.chainId],
                ['Registry', cp.statement.registry],
                ['Приложение', cp.statement.appId],
              ].map(([k, v]) => (
                <div key={k}>
                  <h3>{k}</h3>
                  <Copy value={v} />
                </div>
              ))}
            </details>
          </>
        )}
      </section>
      {cp && (
        <section className="panel form">
          <h2>Включения в цепочку</h2>
          {cp.occurrences.map((o) => (
            <article key={o.publicationId}>
              <h3>
                Блок {o.blockNumber} · {o.chainState}
              </h3>
              <Copy value={o.transactionHash} />
              <Link href={'/events/publication/' + o.publicationId}>
                Свидетельство публикации
              </Link>
            </article>
          ))}
          {cp.occurrencesTruncated && <p>Показаны последние 20 включений.</p>}
        </section>
      )}
    </>
  )
}
