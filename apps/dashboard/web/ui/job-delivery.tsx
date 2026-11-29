import Link from 'next/link'
import { useState, type ReactNode } from 'react'
import {
  consumerReceipt,
  type publicationStatus,
} from '@blobbus/config/publication'
import { readerEvent } from '@blobbus/config/reader-view'
import type { z } from 'zod'
import { ApiError, call, date, useRead } from './api'
import { Copy, ErrorBox } from './shared'

const stages = ['Отправитель', 'Ethereum', 'Проверка', 'Получатель'] as const
type Stage = (typeof stages)[number]
const icons = ['origin', 'chain', 'verify', 'store']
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
  jobTitle,
  onRefresh,
}: {
  draftId: string
  eventId: string
  showConsumer: boolean
  publication?: z.infer<typeof publicationStatus>
  jobTitle?: string
  onRefresh?: () => void
}) {
  const [choice, select] = useState<Stage>()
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
  const statuses = [
    signed
      ? 'Событие подписано'
      : publication?.outboxState === 'ATTENTION_REQUIRED'
        ? 'Нужна проверка'
        : 'Сохранено локально',
    occurrence ? chainState[occurrence.chainState] : missing,
    e ? verification[e.verification] : missing,
    consumerStatus,
  ]
  const done = [
    signed,
    occurrence?.chainState === 'FINALIZED',
    e?.verification === 'VALID',
    confirmed,
  ]
  const facts: Record<
    Stage,
    { title: string; text: string; evidence: ReactNode }
  > = {
    Отправитель: {
      title: 'Кто выдал задание?',
      text: 'Диспетчер фиксирует параметры задания и подписывает событие своим ключом. По идентификатору этого события его можно найти и у получателя.',
      evidence: (
        <>
          {publication?.admission && (
            <p>
              Сервис публикации принял событие{' '}
              {date(publication.admission.acceptedAt)}.
            </p>
          )}
          <details>
            <summary>Идентификатор события</summary>
            <Copy value={eventId} />
          </details>
        </>
      ),
    },
    Ethereum: {
      title: 'Где опубликовано задание?',
      text: 'Сервис собирает события в пакеты и отправляет их в Ethereum. Сначала пакет попадает в блок. Позже сеть подтверждает финальность этого блока.',
      evidence: occurrence ? (
        <>
          <p>
            Блок <b>{occurrence.blockNumber}</b> · {occurrence.transport} ·{' '}
            {chainState[occurrence.chainState]} ·{' '}
            {availability[occurrence.availability]}
          </p>
          <details>
            <summary>Транзакция в сети</summary>
            <Copy value={occurrence.transactionHash} />
          </details>
        </>
      ) : (
        <p>{missing}</p>
      ),
    },
    Проверка: {
      title: 'Как обнаружить подмену?',
      text: 'Независимый читатель извлекает запись из сети, проверяет подпись отправителя, его полномочия и содержимое события.',
      evidence: (
        <>
          <p>{e ? verification[e.verification] : missing}</p>
          <Link href={'/events/' + eventId}>
            Посмотреть результат независимой проверки →
          </Link>
        </>
      ),
    },
    Получатель: {
      title: 'Дошло ли задание до другой системы?',
      text: 'Квитанция появляется, когда система исполнителя сохранила заказ в своей базе. Даже если связь оборвётся и заказ придёт повторно, в базе останется одно задание.',
      evidence: applied ? (
        <>
          <p>
            Задание у получателя {jobStates[local.jobState]} ·{' '}
            {date(local.committedAt)} · позиция {local.sequence}.
          </p>
          <p>
            {confirmed
              ? 'Доставка подтверждена (ACK)'
              : 'Ожидается подтверждение доставки'}
          </p>
          <details>
            <summary>Квитанция локальной транзакции</summary>
            <Copy value={local.commitId} />
          </details>
        </>
      ) : (
        <p>{consumerStatus}</p>
      ),
    },
  }
  const stage = choice ?? (applied ? 'Получатель' : 'Отправитель')
  const selected = facts[stage]
  return (
    <section className="journey" aria-label="Путь задания">
      <div className="journey-map">
        <div className="journey-heading">
          <div>
            <h2>Путь задания</h2>
            {jobTitle && <p>{jobTitle}</p>}
          </div>
          <button
            className="journey-refresh"
            onClick={() => {
              event.refreshMetadata()
              receipt.refreshMetadata()
              onRefresh?.()
            }}
          >
            Обновить этапы
          </button>
        </div>
        <div
          className="journey-stages"
          role="group"
          aria-label="Выберите этап доставки"
        >
          {stages.map((name, i) => (
            <button
              key={name}
              type="button"
              aria-pressed={stage === name}
              onClick={() => select(name)}
              className="journey-stop"
            >
              <span
                className={'journey-symbol ico-' + icons[i]}
                aria-hidden="true"
              >
                <i />
              </span>
              <strong>{name}</strong>
              <span className={'journey-status' + (done[i] ? ' observed' : '')}>
                {done[i] && <span aria-hidden="true">✓ </span>}
                {statuses[i]}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="journey-proof" aria-live="polite">
        <h3>{selected.title}</h3>
        <p>{selected.text}</p>
        <div className="journey-evidence">{selected.evidence}</div>
      </div>
      <ErrorBox message={event.error || receipt.error} />
    </section>
  )
}
