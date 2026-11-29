import { SchedulerFlush } from './scheduler-flush'
import { PolicyEditor, PolicyHistory } from './policy-editor'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { PolicyBudget } from './policy-budget'
import { policyView, senderBudgetResponse } from '@blobbus/config/policy-view'
import { call, useRead, type Session } from './api'
import { Copy, ErrorBox, Heading, Loading } from './shared'
import { confirmPendingChanges } from './unsaved-changes'

export function ActivePolicy({ s }: { s: Session }) {
  const router = useRouter()
  const selected = router.query.version
  const current = useRead(
    () => call('policy-versions/current', policyView),
    'current',
  )
  const finances = useRead(
    () => call('sender-budget', senderBudgetResponse),
    s.userId,
  )
  const read = useRead(
    () =>
      selected
        ? call(
            'policy-versions/' + encodeURIComponent(String(selected)),
            policyView,
          )
        : Promise.resolve(null),
    String(selected ?? ''),
  )
  const view = selected ? read.data : current.data
  const refresh = () => {
    current.refresh()
    finances.refreshMetadata()
    if (selected) read.refresh()
  }
  return (
    <>
      <Heading title={selected ? 'Версия политики' : 'Действующая политика'}>
        <button onClick={() => { if (confirmPendingChanges()) refresh() }}>Обновить</button>
      </Heading>
      {selected && <Link href="/streams/policy">Действующая политика</Link>}
      <ErrorBox message={read.error ?? current.error} />
      {!read.error && !current.error && !view && <Loading />}
      {view && (
        <>
          <section className="panel form">
            <h2>Версия {view.version}</h2>
            <p>
              {
                {
                  ACTIVE: 'Действует',
                  DRAFT: 'Черновик',
                  VALIDATED: 'Проверена',
                  RETIRED: 'Заменена',
                }[view.state]
              }
            </p>
            <dl className="facts">
              <dt>Базовая версия</dt>
              <dd>{view.baseVersion ?? 'Исходная конфигурация установки'}</dd>
              <dt>Ревизия</dt>
              <dd>{view.revision}</dd>
              {view.activatedAt && (
                <>
                  <dt>Активация</dt>
                  <dd>
                    <time dateTime={view.activatedAt}>
                      {new Date(view.activatedAt).toLocaleString('ru-RU')}
                    </time>
                  </dd>
                </>
              )}
              {view.reason && (
                <>
                  <dt>Основание</dt>
                  <dd>{view.reason}</dd>
                </>
              )}
              {view.activatedBy && (
                <>
                  <dt>Инициатор</dt>
                  <dd>
                    <Copy value={view.activatedBy} />
                  </dd>
                </>
              )}
              <dt>Приложение</dt>
              <dd>
                <Copy value={view.appId} />
              </dd>
              <dt>SHA-256 конфигурации</dt>
              <dd>
                <Copy value={view.configDigest} />
              </dd>
            </dl>
          </section>
          <section className="panel form">
            <h2>Сроки отправки</h2>
            <p>
              Отсчёт начинается после записи события в очередь. Срок относится к
              приёму транзакции RPC. Включение в блок и финальность проверяются
              отдельно.
            </p>
            <dl className="facts">
              {[
                ['Срочный', view.document.urgentMs],
                ['Стандартный', view.document.standardMs],
                ['Массовый', view.document.bulkMs],
              ].map(([label, ms]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{ms} мс</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="panel form">
            <h2>Планировщик и лимиты</h2>
            <dl className="facts">
              {[
                [
                  'Алгоритм',
                  view.document.scheduler?.algorithm ??
                    'FIFO с проверкой срока',
                ],
                ['Общий лимит очереди', view.document.globalCap],
                ['Лимит очереди производителя', view.document.producerCap],
                ['Срочный приём, байт/с', view.document.globalRate],
                [
                  'Общий запас срочного приёма, байт',
                  view.document.globalBurst,
                ],
                [
                  'Срочный приём производителя, байт/с',
                  view.document.producerRate,
                ],
                ['Запас производителя, байт', view.document.producerBurst],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {Object.entries(view.document.scheduler?.weights ?? {}).map(
              ([producer, weight]) => (
                <div key={producer}>
                  Вес {weight} · <Copy value={producer} />
                </div>
              ),
            )}
          </section>
          <ErrorBox message={finances.error} />
          {finances.data && (
            <PolicyBudget
              budget={finances.data.budget}
              limits={view.document.money}
              current={
                view.state === 'ACTIVE' &&
                view.version === finances.data.budget?.version
              }
            />
          )}
          {current.data &&
            s.scopes.includes('scheduler:operate') &&
            ['owner', 'operator'].includes(s.role) && (
              <PolicyEditor
                key={view.version + '/' + view.revision}
                s={s}
                view={view}
                deploymentLimits={finances.data?.budget?.deployment}
                active={current.data.version}
                refresh={refresh}
              />
            )}
        </>
      )}
      {!selected &&
        s.scopes.includes('scheduler:operate') &&
        ['owner', 'operator'].includes(s.role) && <SchedulerFlush s={s} />}
      <PolicyHistory />
    </>
  )
}
