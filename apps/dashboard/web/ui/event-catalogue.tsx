import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import {
  eventSearchFilters,
  eventSearchPage,
} from '@blobbus/config/reader-view'
import { PageControls, useEventPage } from './event-page'
import { Field } from './shared'

const selectors = {
  verification: [
    'Проверка события',
    'UNVERIFIED',
    'VALID',
    'INVALID',
    'CONFLICT',
  ],
  transport: ['Транспорт', 'BLOB', 'CALLDATA'],
  chainState: ['Состояние включения', 'INCLUDED', 'FINALIZED', 'ORPHANED'],
  availability: [
    'Доступность включения',
    'UNKNOWN',
    'AVAILABLE',
    'UNAVAILABLE',
    'CORRUPT',
  ],
  serviceClass: ['Класс обслуживания', '1', '2', '3'],
  timeField: [
    'Источник времени',
    'firstSeenAt',
    'createdAt',
    'includedAt',
    'finalizedAt',
  ],
}
const fields = {
  eventId: 'Идентификатор события',
  laneId: 'Lane ID',
  streamId: 'Stream ID',
  producer: 'Адрес производителя',
  producerEpoch: 'Эпоха производителя',
  schemaId: 'Идентификатор схемы',
  sequenceFrom: 'С позиции',
  sequenceTo: 'По позицию',
  txHash: 'Хеш транзакции',
  blockFrom: 'С блока',
  blockTo: 'По блок',
  timeFrom: 'С даты (UTC)',
  timeTo: 'По дату (UTC)',
}

export function EventCatalogue() {
  const router = useRouter()
  if (!router.isReady) return null
  const input = { ...router.query }
  delete input.segments
  const parsed = eventSearchFilters.safeParse(input)
  if (!parsed.success)
    return (
      <section className="panel form">
        <p role="alert">Проверьте фильтры в адресе страницы.</p>
        <Link href="/events">Сбросить фильтры</Link>
      </section>
    )
  const selection: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed.data))
    if (v !== undefined) selection[k] = v
  return (
    <Catalogue
      key={new URLSearchParams(selection).toString()}
      selection={selection}
    />
  )
}

function Catalogue({ selection }: { selection: Record<string, string> }) {
  const router = useRouter()
  const state = useEventPage('', 'events', eventSearchPage, selection)
  const started = useRef(false)
  const [filterError, setFilterError] = useState('')
  useEffect(() => {
    if (!started.current) {
      started.current = true
      void state.load(0, true, selection)
    }
  }, [selection, state])
  const form = (
    <details>
      <summary>
        Фильтры событий
        {Object.keys(selection).length
          ? ` (${Object.keys(selection).length})`
          : ''}
      </summary>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          const query: Record<string, string> = {}
          for (const [k, v] of new FormData(e.currentTarget))
            if (typeof v === 'string' && v) query[k] = v
          const parsed = eventSearchFilters.safeParse(query)
          if (!parsed.success) {
            const key = String(parsed.error.issues[0]?.path[0] ?? '')
            setFilterError(
              'Проверьте поле «' +
                (fields[key as keyof typeof fields] ?? key) +
                '».',
            )
            return
          }
          setFilterError('')
          if (
            Object.keys({ ...query, ...selection }).every(
              (k) => query[k] === selection[k],
            )
          )
            void state.load(0, true, selection)
          else void router.push({ pathname: '/events', query })
        }}
      >
        {Object.entries(selectors).map(([name, [label, ...options]]) => (
          <Field key={name} title={label!}>
            <select name={name} defaultValue={selection[name] ?? ''}>
              <option value="">
                {name === 'timeField' ? 'Первое наблюдение reader' : 'Все'}
              </option>
              {options.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </Field>
        ))}
        {Object.entries(fields).map(([name, label]) => (
          <Field key={name} title={label}>
            <input
              name={name}
              defaultValue={selection[name] ?? ''}
              placeholder={
                name === 'timeFrom' || name === 'timeTo'
                  ? '2026-11-28T12:00:00Z'
                  : undefined
              }
              pattern={
                [
                  'sequenceFrom',
                  'sequenceTo',
                  'blockFrom',
                  'blockTo',
                  'producerEpoch',
                ].includes(name)
                  ? '0|[1-9][0-9]{0,19}'
                  : name === 'producer'
                    ? '0x[0-9a-f]{40}'
                    : name === 'timeFrom' || name === 'timeTo'
                      ? undefined
                      : '0x[0-9a-f]{64}'
              }
            />
          </Field>
        ))}
        {filterError && <p role="alert">{filterError}</p>}
        <button type="submit" disabled={state.busy}>
          Найти события
        </button>
        {Object.keys(selection).length > 0 && (
          <Link href="/events">Сбросить фильтры</Link>
        )}
      </form>
    </details>
  )
  return (
    <section className="panel form" aria-label="Каталог событий reader">
      <h2>Каталог событий reader</h2>
      {selection.laneId && <Link href={'/events/lane/' + selection.laneId}>Непрерывные позиции и конфликты lane</Link>}
      <PageControls state={state} filterForm={form} label="Обновить список" />
      {state.page && !state.page.items.length && (
        <p>
          {Object.keys(selection).length
            ? 'По фильтрам событий ничего не найдено.'
            : 'Доступных событий пока нет.'}
        </p>
      )}
      {state.page?.items.map((row) => (
        <article className="publication event-result" key={row.eventId}>
          <h3>
            <Link href={'/events/' + row.eventId}>{row.eventId}</Link>
          </h3>
          <dl className="facts">
            {[
              ['Позиция', row.sequence],
              ['Тип события', row.eventType],
              ['Размер payload, байт', row.payloadBytes],
              ['Проверка', row.verification],
              ['Количество включений', row.occurrenceCount],
              ...(row.occurrenceCount === '0' ? [] : [
                ['Транспорт', row.transports.join(', ')],
                ['Состояния включений', row.chainStates.join(', ')],
                ['Доступность', row.availability.join(', ')],
                ['Структура пакетов', row.batchStates.join(', ') || 'Нет результата'],
              ]),
              [
                'Причины ожидания доставки',
                row.blockingReasons.join(', ') || 'Нет',
              ],
            ].map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <details>
            <summary>Идентификаторы и время</summary>
            <dl className="facts">
              {[
                ['Приложение', row.appId],
                ['Поток', row.streamId],
                ['Lane ID', row.laneId],
                ['Производитель', row.producer],
                ['Эпоха', row.producerEpoch],
                ['Схема', row.schemaId],
                ['Класс обслуживания', row.serviceClass],
                [
                  'Время производителя, мс Unix (недоверенное)',
                  row.createdAtMs,
                ],
                ['Первое наблюдение reader', row.firstSeenAt],
                ['Принято publisher', '— (время приёма хранит publisher)'],
              ].map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </article>
      ))}
    </section>
  )
}
