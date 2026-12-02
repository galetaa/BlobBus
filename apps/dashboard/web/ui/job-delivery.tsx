import { consumerReceipt, type publicationStatus } from '@blobbus/config/publication'
import { readerEvent } from '@blobbus/config/reader-view'
import Link from 'next/link'
import { useState } from 'react'
import type { z } from 'zod'
import { ApiError, call, date, useRead } from './api'
import { Copy, ErrorBox } from './shared'
import { useActivePolling } from './use-active-polling'

const verification = { VALID: 'Подлинность подтверждена', INVALID: 'Проверка отклонена', CONFLICT: 'Обнаружен конфликт', UNVERIFIED: 'Ожидает проверки' }
const chainState = { FINALIZED: 'Блок финализирован', INCLUDED: 'Включено в блок', ORPHANED: 'Блок выбыл из цепочки' }
const availability = { AVAILABLE: 'Данные доступны', UNAVAILABLE: 'Данные недоступны', CORRUPT: 'Данные повреждены', UNKNOWN: 'Доступность уточняется' }
const jobStates = { CREATED: 'создано', STARTED: 'в работе', COMPLETED: 'завершено', FAILED: 'ошибка выполнения' }
type Tone = 'complete' | 'active' | 'waiting' | 'attention'

export function JobDelivery({ draftId, eventId, showConsumer, publication, onRefresh, active = true }: {
  draftId: string
  eventId: string
  showConsumer: boolean
  publication?: z.infer<typeof publicationStatus>
  onRefresh?: () => void
  active?: boolean
}) {
  const event = useRead(async () => {
    try { return await call('events/' + eventId, readerEvent) }
    catch (error) {
      if (error instanceof ApiError && error.code === 'READER_NOT_CONFIGURED') return 'NOT_CONFIGURED' as const
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }, eventId)
  const receipt = useRead(() => showConsumer ? call('jobs/drafts/' + draftId + '/consumer', consumerReceipt) : Promise.resolve(null), draftId + ':' + showConsumer)
  const readerMissing = event.data === 'NOT_CONFIGURED' && !event.error
  useActivePolling(event.refreshMetadata, eventId, !!event.error, active && !readerMissing)
  useActivePolling(receipt.refreshMetadata, draftId + showConsumer, !!receipt.error, active && showConsumer)
  const [selected, setSelected] = useState<number | null>(null)
  const e = event.data === 'NOT_CONFIGURED' ? null : event.data, local = receipt.data
  const occurrences = e?.occurrences ?? []
  const occurrence = occurrences.find((o) => o.chainState === 'FINALIZED') ?? occurrences.find((o) => o.chainState === 'INCLUDED') ?? occurrences[0]
  const signed = ['READY_TO_SEND', 'ADMITTED', 'CONFIRMED'].includes(publication?.outboxState ?? '')
  const applied = local?.state === 'APPLIED'
  const confirmed = applied && local.acknowledged
  const waitingForFinality = !applied && !event.error && e?.verification === 'VALID'
    && e.authorizationResult === 'AUTHORIZED' && e.blockingReasons.includes('NOT_FINALIZED')
    && !e.blockingReasons.includes('READER_HALTED') && !e.blockingReasons.includes('CONFLICT')
    && occurrences.some((o) => o.chainState === 'INCLUDED' && o.availability === 'AVAILABLE')
  const missing = readerMissing ? 'Проверка сети не подключена' : event.error ? 'Источник недоступен' : event.data === undefined ? 'Проверяем состояние…' : 'Ожидает наблюдения'
  let consumerStatus = 'Ожидает применения'
  if (!showConsumer) consumerStatus = 'Доступ ограничен'
  else if (receipt.error) consumerStatus = 'Источник недоступен'
  else if (!local) consumerStatus = 'Проверяем состояние…'
  else if (local.state === 'NOT_CONFIGURED') consumerStatus = 'Получатель не подключён'
  else if (applied) consumerStatus = confirmed ? 'Доставка подтверждена' : 'Сохранено получателем'
  const stages: { title: string; status: string; tone: Tone; explanation: string }[] = [
    { title: 'Подготовка',
      status: publication?.admission ? 'Принято к отправке' : signed ? 'Задание подписано' : publication?.outboxState === 'ATTENTION_REQUIRED' ? 'Требуется проверка отправки' : 'Ожидает подписи',
      tone: publication?.outboxState === 'ATTENTION_REQUIRED' ? 'attention' : publication?.admission ? 'complete' : 'active',
      explanation: publication?.admission ? 'Подписанное событие принято. Планировщик объединит его с подходящими событиями, сохранив порядок потока и учитывая приоритет.' : publication?.outboxState === 'PENDING_SIGNATURE' ? 'Задание сохранено в локальной очереди и ожидает подписи отправителя.' : 'Отправитель сохраняет данные и подпись перед передачей. Повтор запроса использует то же событие.' },
    { title: 'Публикация', status: occurrence ? chainState[occurrence.chainState] : missing,
      tone: event.error || occurrence?.chainState === 'ORPHANED' ? 'attention' : occurrence?.chainState === 'FINALIZED' ? 'complete' : publication?.admission ? 'active' : 'waiting',
      explanation: readerMissing ? 'Команда публикации сохранена. Чтобы увидеть, вошло ли событие в блок Ethereum, нужен подключённый сервис проверки сети.' : event.error ? 'Не удалось прочитать состояние события. Панель повторит запрос автоматически.' : occurrence?.chainState === 'ORPHANED' ? 'Блок выбыл из цепочки. Система продолжает уточнять исход; прежнее включение не считается финальной доставкой.' : occurrence?.chainState === 'FINALIZED' ? 'Включение в цепочку подтверждено как финальное. Данные и подписи проверяются независимо от отправителя.' : 'Событие ожидает публикации или финальности блока. Отсутствие наблюдения пока не означает ошибку отправки.' },
    { title: 'Проверка', status: e ? verification[e.verification] : missing,
      tone: event.error || e?.verification === 'INVALID' || e?.verification === 'CONFLICT' || occurrence?.availability === 'CORRUPT' ? 'attention' : e?.verification === 'VALID' && occurrence?.availability === 'AVAILABLE' ? 'complete' : occurrence ? 'active' : 'waiting',
      explanation: readerMissing ? 'Проверка подписи и данных появится после подключения сервиса проверки сети.' : e?.verification === 'CONFLICT' ? 'Обнаружены противоречащие друг другу подлинные события. Спорный поток требует разбора.' : e?.verification === 'INVALID' ? 'Независимая проверка отклонила событие. Откройте его карточку, чтобы увидеть причину.' : 'Независимый сервис проверяет подпись, содержимое и порядок событий. Для применения нужны также доступные данные и финальность.' },
    { title: 'Получение', status: consumerStatus,
      tone: receipt.error ? 'attention' : applied ? 'complete' : 'waiting',
      explanation: confirmed ? 'Получатель сохранил событие и подтвердил доставку. Повторная передача не создаст второе действие.' : applied ? 'Получатель уже сохранил событие. Подтверждение доставки ещё не наблюдается.' : !showConsumer ? 'У этой учётной записи нет доступа к состоянию получателя.' : local?.state === 'NOT_CONFIGURED' ? 'Подключите получателя, чтобы наблюдать применение задания.' : 'Получатель применяет только проверенное финальное событие с непрерывным порядком. Пока подтверждения нет, задание не помечается доставленным.' },
  ]
  const next = stages.findIndex((x) => x.tone === 'attention')
  const pending = stages.findIndex((x) => x.tone !== 'complete')
  const current = selected ?? (next >= 0 ? next : pending >= 0 ? pending : 3)
  const stage = stages[current]!
  return <section className="panel delivery-flow" aria-label="Журнал передачи">
    <div className="paneltitle"><div><h2>Состояние доставки</h2><p role="status" className={waitingForFinality ? undefined : 'muted'}>
      {waitingForFinality ? 'Подпись и данные проверены. Ожидание финальности сети.' : 'Выберите этап, чтобы увидеть подробности.'}
    </p></div><button onClick={() => { event.refreshMetadata(); receipt.refreshMetadata(); onRefresh?.() }}>Обновить журнал</button></div>
    <ol className="delivery-stages">
      {stages.map((item, index) => <li key={item.title} className={item.tone}>
        <button className="delivery-step" aria-pressed={current === index} aria-controls="delivery-stage-details" onClick={() => setSelected(index)}>
          <span className="delivery-marker" aria-hidden="true">{item.tone === 'complete' ? '✓' : item.tone === 'attention' ? '!' : index + 1}</span>
          <strong>{item.title}</strong><small>{item.status}</small>
        </button>
      </li>)}
    </ol>
    <div id="delivery-stage-details" className={'delivery-stage-detail ' + stage.tone}>
      <h3>{stage.status}</h3><p>{stage.explanation}</p>
      {current === 0 && publication?.admission && <dl className="compact-facts"><div><dt>Принято</dt><dd>{date(publication.admission.acceptedAt)}</dd></div><div><dt>Срок доставки</dt><dd>{date(publication.admission.deadlineAt)}</dd></div></dl>}
      {current === 1 && occurrence && <dl className="compact-facts"><div><dt>Блок</dt><dd>{occurrence.blockNumber}</dd></div><div><dt>Транспорт</dt><dd>{occurrence.transport}</dd></div><div><dt>Наблюдение</dt><dd>{date(occurrence.finalizedAt ?? occurrence.observedAt)}</dd></div></dl>}
      {current === 2 && occurrence && <p className="delivery-availability">{availability[occurrence.availability]}</p>}
      {current === 3 && applied && <><p className="delivery-availability">Задание {jobStates[local.jobState]} · сохранено {date(local.committedAt)}</p><details><summary>Квитанция получателя</summary><Copy value={local.commitId} /></details></>}
      {(current === 1 || current === 2) && e && <Link href={'/events/' + eventId}>Открыть событие</Link>}
    </div>
    <ErrorBox message={event.error || receipt.error} />
  </section>
}
