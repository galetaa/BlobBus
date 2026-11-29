import {
  consumerReceipt,
  type publicationStatus,
} from '@blobbus/config/publication'
import { readerEvent } from '@blobbus/config/reader-view'
import type { z } from 'zod'
import { ApiError, call, date, useRead } from './api'
import { Copy, ErrorBox } from './shared'

const verification = {
  VALID: 'Подлинность подтверждена',
  INVALID: 'Проверка отклонена',
  CONFLICT: 'Обнаружен конфликт',
  UNVERIFIED: 'Ожидает проверки',
}
const chainState = {
  FINALIZED: 'Блок финализирован',
  INCLUDED: 'Включено в блок',
  ORPHANED: 'Блок выбыл из цепочки',
}
const availability = {
  AVAILABLE: 'Данные доступны',
  UNAVAILABLE: 'Данные недоступны',
  CORRUPT: 'Данные повреждены',
  UNKNOWN: 'Доступность уточняется',
}
const jobStates = {
  CREATED: 'создано',
  STARTED: 'в работе',
  COMPLETED: 'завершено',
  FAILED: 'ошибка выполнения',
}

export function JobDelivery({
  draftId,
  eventId,
  showConsumer,
  publication,
  onRefresh,
}: {
  draftId: string
  eventId: string
  showConsumer: boolean
  publication?: z.infer<typeof publicationStatus>
  onRefresh?: () => void
}) {
  const event = useRead(async () => {
    try {
      return await call('events/' + eventId, readerEvent)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }, eventId)
  const receipt = useRead(
    () =>
      showConsumer
        ? call('jobs/drafts/' + draftId + '/consumer', consumerReceipt)
        : Promise.resolve(null),
    draftId + ':' + showConsumer,
  )
  const e = event.data,
    local = receipt.data
  const list = e?.occurrences ?? []
  const occurrence =
    list.find((o) => o.chainState === 'FINALIZED') ??
    list.find((o) => o.chainState === 'INCLUDED') ??
    list[0]
  const signed = ['READY_TO_SEND', 'ADMITTED', 'CONFIRMED'].includes(
    publication?.outboxState ?? '',
  )
  const applied = local?.state === 'APPLIED'
  const confirmed = applied && local.acknowledged
  const missing = event.error
    ? 'Источник недоступен'
    : event.data === undefined
      ? 'Загрузка…'
      : 'Пока нет наблюдения'
  let consumerStatus = 'Ожидает применения'
  if (!showConsumer) consumerStatus = 'Доступ ограничен'
  else if (receipt.error) consumerStatus = 'Источник недоступен'
  else if (!local) consumerStatus = 'Загрузка…'
  else if (local.state === 'NOT_CONFIGURED')
    consumerStatus = 'Сервис не подключён'
  else if (applied)
    consumerStatus = confirmed ? 'Доставка подтверждена' : 'Сохранено локально'
  return (
    <section className="panel desk-log" aria-label="Журнал передачи">
      <div className="paneltitle">
        <h2>Журнал передачи</h2>
        <button
          onClick={() => {
            event.refreshMetadata()
            receipt.refreshMetadata()
            onRefresh?.()
          }}
        >
          Обновить журнал
        </button>
      </div>
      <ol>
        <li>
          <span>Отправитель</span>
          <div>
            <strong>
              {publication?.admission
                ? 'Подписанное задание принято к отправке'
                : signed
                  ? 'Задание подписано'
                  : publication?.outboxState === 'ATTENTION_REQUIRED'
                    ? 'Требуется проверка отправки'
                    : 'Ожидает подписи'}
            </strong>
            {publication?.admission && (
              <small>{date(publication.admission.acceptedAt)}</small>
            )}
          </div>
        </li>
        <li>
          <span>Ethereum</span>
          <div>
            <strong>
              {occurrence ? chainState[occurrence.chainState] : missing}
            </strong>
            {occurrence && (
              <small>
                Блок {occurrence.blockNumber} · {occurrence.transport} ·{' '}
                {date(occurrence.finalizedAt ?? occurrence.observedAt)}
              </small>
            )}
          </div>
        </li>
        <li>
          <span>Независимая проверка</span>
          <div>
            <strong>{e ? verification[e.verification] : missing}</strong>
            {occurrence && (
              <small>{availability[occurrence.availability]}</small>
            )}
          </div>
        </li>
        <li>
          <span>Получатель</span>
          <div>
            <strong className={confirmed ? 'desk-confirmed' : ''}>
              {consumerStatus}
            </strong>
            {applied && (
              <>
                <small>
                  Задание {jobStates[local.jobState]} · сохранено{' '}
                  {date(local.committedAt)}
                </small>
                <details>
                  <summary>Квитанция получателя</summary>
                  <Copy value={local.commitId} />
                </details>
              </>
            )}
          </div>
        </li>
      </ol>
      <ErrorBox message={event.error || receipt.error} />
    </section>
  )
}
