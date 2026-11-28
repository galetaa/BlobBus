import Link from 'next/link'
import { useRouter } from 'next/router'
import { laneSearchFilters, laneSearchPage } from '@blobbus/config/reader-view'
import { useState } from 'react'
import { PageControls, useCataloguePage } from './event-page'
import { Field, Heading } from './shared'

const fields = {
  laneId: 'Lane ID',
  streamId: 'Stream ID',
  producer: 'Адрес производителя',
  producerEpoch: 'Эпоха производителя',
}
export function LaneCatalogue() {
  const router = useRouter()
  if (!router.isReady) return null
  const input = { ...router.query }
  delete input.segments
  const checked = laneSearchFilters.safeParse(input)
  if (!checked.success)
    return (
      <section className="panel form">
        <p role="alert">Проверьте фильтры в адресе страницы.</p>
        <Link href="/events/lanes">Сбросить фильтры</Link>
      </section>
    )
  const selection: Record<string, string> = {}
  for (const [k, v] of Object.entries(checked.data))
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
  const state = useCataloguePage('lanes', laneSearchPage, selection)
  const [error, setError] = useState('')
  const filterForm = (
    <details>
      <summary>Фильтры lane</summary>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault()
          const query: Record<string, string> = {}
          for (const [k, v] of new FormData(e.currentTarget))
            if (typeof v === 'string' && v) query[k] = v
          const checked = laneSearchFilters.safeParse(query)
          if (!checked.success) {
            const key = checked.error.issues[0]?.path[0] as keyof typeof fields
            setError('Проверьте поле «' + (fields[key] ?? 'Состояние') + '».')
            return
          }
          setError('')
          if (
            Object.keys({ ...query, ...selection }).every(
              (k) => query[k] === selection[k],
            )
          )
            void state.load(0, true, selection)
          else void router.push({ pathname: '/events/lanes', query })
        }}
      >
        {Object.entries(fields).map(([k, label]) => (
          <Field key={k} title={label}>
            <input
              name={k}
              defaultValue={selection[k] ?? ''}
              pattern={
                k === 'producerEpoch'
                  ? '0|[1-9][0-9]{0,19}'
                  : k === 'producer'
                    ? '0x[0-9a-f]{40}'
                    : '0x[0-9a-f]{64}'
              }
            />
          </Field>
        ))}
        <Field title="Состояние">
          <select name="state" defaultValue={selection.state ?? ''}>
            <option value="">Все</option>
            <option value="GAP">Есть пропуск</option>
            <option value="CONFLICT">Конфликт событий</option>
            <option value="PENDING">Ожидает пересчёта</option>
            <option value="CURRENT">Позиции рассчитаны</option>
          </select>
        </Field>
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={state.busy}>
          Найти lane
        </button>
        {Object.keys(selection).length > 0 && (
          <Link href="/events/lanes">Сбросить фильтры</Link>
        )}
      </form>
    </details>
  )
  return (
    <>
      <Link href="/events">К событиям</Link>
      <Heading title="Каталог lane" />
      <section className="panel form" aria-label="Список lane">
        <PageControls
          label="Обновить список"
          state={state}
          filterForm={filterForm}
        />
        {state.page && !state.page.items.length && (
          <p>
            {Object.keys(selection).length
              ? 'По фильтрам ничего не найдено.'
              : 'Доступных lane пока нет.'}
          </p>
        )}
        {state.page?.items.map((row) => (
          <article className="publication" key={row.laneId}>
            <h3>
              <Link className="hash-link" href={'/events/lane/' + row.laneId}>
                {row.laneId}
              </Link>
            </h3>
            <dl className="facts">
              {[
                ['Поток', row.laneKey.streamId],
                ['Производитель', row.laneKey.producer],
                ['Эпоха', row.laneKey.producerEpoch],
                ...(row.projection.state === 'PENDING'
                  ? [['Позиции reader', 'Ожидают пересчёта']]
                  : [
                      ['Наблюдаемая позиция', row.projection.observed.sequence],
                      [
                        'Финализированная позиция',
                        row.projection.finalized.sequence,
                      ],
                      ...(row.projection.firstGap
                        ? [['Первый пропуск', row.projection.firstGap]]
                        : []),
                    ]),
                ...(row.conflictAt
                  ? [['Первая спорная позиция', row.conflictAt]]
                  : []),
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd className="hash-link">{v}</dd>
                </div>
              ))}
            </dl>
            {row.readerHalted && <p>Reader остановлен</p>}
            <Link href={{ pathname: '/events', query: { laneId: row.laneId } }}>
              История событий этой lane
            </Link>
          </article>
        ))}
      </section>
    </>
  )
}
