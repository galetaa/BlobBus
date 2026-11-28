import Link from 'next/link'
import { useState } from 'react'
import { z } from 'zod'
import { readerPublication, retrievalIssues } from '@blobbus/config/reader-view'
import { call, useRead, type Session } from './api'
import { RetrievalRetry } from './retrieval-retry'
import { Copy, ErrorBox, Field, Heading, Loading } from './shared'

export function PublicationDetail({ id, session }: { id: string; session: Session }) {
  const read = useRead(
    () => call('publications/' + encodeURIComponent(id), readerPublication),
    id,
  )
  const p = read.data
  return (
    <>
      <Link href="/events/publications">Архив и получение данных</Link>
      <Heading title="Публикация в сети">
        <button onClick={read.refreshMetadata}>Обновить сведения</button>
      </Heading>
      <ErrorBox message={read.error} />
      {!p && !read.error && <Loading />}
      {p && (
        <>
          <section className="panel">
            <h2>Свидетельство reader</h2>
            <dl className="dispatch-facts">
              <dt>Публикация</dt>
              <dd>
                <Copy value={p.publicationId} />
              </dd>
              <dt>Состояние блока</dt>
              <dd>{p.chainState}</dd>
              <dt>Доступность данных</dt>
              <dd>{p.availability}</dd>
              <dt>
                {p.transport === 'CHECKPOINT'
                  ? 'Проверка контрольной точки'
                  : 'Проверка пакета'}
              </dt>
              <dd>
                {!p.directCall
                  ? 'Маршрут извлечения не поддерживается'
                  : p.verificationPending
                    ? 'Ожидает проверки'
                    : (p.batchStatus ?? 'Обработана')}
              </dd>
              <dt>Транспорт</dt>
              <dd>{p.transport}</dd>
              <dt>
                {p.directCall
                  ? 'Плательщик'
                  : 'Адрес посредника в логе Registry'}
              </dt>
              <dd>
                <Copy value={p.publisher} />
              </dd>
              <dt>Блок</dt>
              <dd>
                {p.blockNumber}
                <Copy value={p.blockHash} />
              </dd>
              <dt>Транзакция</dt>
              <dd>
                <Copy value={p.transactionHash} />
              </dd>
              <dt>Индекс транзакции / лога</dt>
              <dd>
                {p.transactionIndex} / {p.logIndex}
              </dd>
              <dt>Первое наблюдение</dt>
              <dd>{p.observedAt}</dd>
              {p.verifiedAt && (
                <>
                  <dt>Время проверки</dt>
                  <dd>{p.verifiedAt}</dd>
                </>
              )}
              {p.batchHash && (
                <>
                  <dt>Хеш пакета</dt>
                  <dd>
                    <Copy value={p.batchHash} />
                  </dd>
                </>
              )}
            </dl>
            {!p.directCall && (
              <p>
                Reader обнаружил внутренний вызов Registry. Для извлечения
                поддерживается прямой вызов (UNSUPPORTED_INTERNAL_CALL).
              </p>
            )}
            {p.checkpointAuthorization && (
              <p>Авторизация контрольной точки · {p.checkpointAuthorization}</p>
            )}
            {p.checkpointId && (
              <Link href={'/events/checkpoint/' + p.checkpointId}>
                Открыть контрольную точку
              </Link>
            )}
          </section>
          <RetrievalRetry publication={p} session={session} refresh={read.refreshMetadata} />
          <section className="panel">
            <h2>Получение данных</h2>
            {p.announcedVersionedHash && (
              <>
                <h3>Versioned hash из Registry</h3>
                <Copy value={p.announcedVersionedHash} />
              </>
            )}
            {p.verifiedKzg && (
              <>
                <h3>Проверенный KZG commitment</h3>
                <Copy value={p.verifiedKzg.commitment} />
                {p.verifiedKzg.slot && (
                  <p>
                    Слот {p.verifiedKzg.slot} · индекс blob в блоке{' '}
                    {p.verifiedKzg.blockBlobIndex}
                  </p>
                )}
              </>
            )}
            {p.archiveCopy && (
              <>
                <h3>Архивная копия reader</h3>
                <p>
                  {p.archiveCopy.state} · попыток {p.archiveCopy.attempts}
                  {p.archiveCopy.reason && ' · ' + p.archiveCopy.reason}
                </p>
                {p.archiveCopy.objectSha256 && (
                  <>
                    <p>
                      SHA-256 подтверждённой копии · {p.archiveCopy.verifiedAt}
                    </p>
                    <Copy value={p.archiveCopy.objectSha256} />
                  </>
                )}
              </>
            )}
            {p.retrieval && (
              <p>
                Состояние задания · {p.retrieval.state}. Поколение ·{' '}
                {p.retrieval.generation}.
                {p.retrieval.reason && ' Причина · ' + p.retrieval.reason + '.'}
                {p.retrieval.nextAttemptAt &&
                  ' Следующая попытка · ' + p.retrieval.nextAttemptAt + '.'}
              </p>
            )}
            {p.observations.length ? (
              <ol>
                {p.observations.map((o) => (
                  <li key={o.generation + '/' + o.sourceOrder}>
                    <p>
                      {o.observedAt} · {o.sourceId ?? o.source} · {o.outcome}
                      {o.reason && ' · ' + o.reason}
                    </p>
                    {o.quarantine && (
                      <p>
                        Карантин · {o.quarantine.kind}{' '}
                        <Copy value={o.quarantine.id} />
                      </p>
                    )}
                    {o.sha256 && (
                      <>
                        <span>Наблюдаемый SHA-256</span>
                        <Copy value={o.sha256} />
                      </>
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <p>Результатов получения пока нет.</p>
            )}
            {p.observationsTruncated && (
              <p>Показаны последние 20 наблюдений.</p>
            )}
          </section>
          {p.transport !== 'CHECKPOINT' && (
            <section className="panel">
              <h2>Записи пакета в вашей области доступа</h2>
              {p.records.length ? (
                <ul>
                  {p.records.map((r) => (
                    <li key={r.recordIndex}>
                      <p>
                        Запись {r.recordIndex} · {r.result}
                      </p>
                      <p>
                        {r.authenticAuthorized
                          ? 'Подпись и полномочия производителя подтверждены.'
                          : 'Проверка подписи и полномочий производителя не пройдена.'}
                      </p>
                      <Link href={'/events/' + r.eventId}>{r.eventId}</Link>
                      <p>
                        <Link href={'/events/lane/' + r.laneId}>Поток</Link> ·
                        позиция {r.sequence}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>Доступных для просмотра записей пока нет.</p>
              )}
            </section>
          )}
        </>
      )}
    </>
  )
}

export function RetrievalIssues() {
  const read = useRead(
    () => call('retrieval-issues', retrievalIssues),
    'retrieval-issues',
  )
  const [id, setId] = useState('')
  return (
    <>
      <Link href="/events">События и восстановление</Link>
      <Heading title="Архив и получение данных">
        <button onClick={read.refreshMetadata}>Обновить список</button>
      </Heading>
      <section className="panel">
        <h2>Проблемы получения в канонической цепочке</h2>
        <ErrorBox message={read.error} />
        {!read.data && !read.error && <Loading />}
        {read.data &&
          (read.data.items.length ? (
            <ol>
              {read.data.items.map((p) => (
                <li key={p.publicationId}>
                  <Link href={'/events/publication/' + p.publicationId}>
                    Блок {p.blockNumber} · {p.transport} · {p.availability}
                  </Link>
                  <p>
                    {p.reason ?? p.chainState}
                    {p.archiveState && ' · архив ' + p.archiveState}
                  </p>
                  <Copy value={p.transactionHash} />
                </li>
              ))}
            </ol>
          ) : (
            <p>Текущих проблем получения нет.</p>
          ))}
        {read.data?.hasMore && (
          <p>
            Показаны 50 последних публикаций с проблемами получения. Остальные
            доступны по идентификатору.
          </p>
        )}
      </section>
      <section className="panel form">
        <Field title="Идентификатор публикации">
          <input
            value={id}
            onChange={(e) => setId(e.target.value.trim().toLowerCase())}
          />
        </Field>
        {z.uuid().safeParse(id).success && (
          <Link href={'/events/publication/' + id}>Открыть публикацию</Link>
        )}
      </section>
    </>
  )
}
