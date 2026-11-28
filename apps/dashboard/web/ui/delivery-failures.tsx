import { DeliveryReplay } from './delivery-replay'
import type { Session } from './api'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/router'
import { z } from 'zod'
import { dlqPage } from '@blobbus/config/reader-view'
import { PageControls, useEventPage } from './event-page'
import { Copy, Heading, Field } from './shared'

const explanations = {
  TRANSIENT_HANDLER_ERROR: 'Временная ошибка обработчика',
  LOCAL_STORAGE_ERROR: 'Ошибка локального хранилища',
  VALIDATION_FAILED: 'Проверка у получателя завершилась ошибкой',
  LEASE_EXPIRED: 'Истёк срок подтверждения доставки',
}

export function DeliveryFailures({
  subscription,
  session,
}: {
  session: Session
  subscription: string | undefined
}) {
  const router = useRouter()
  const [selected, setSelected] =
    useState<z.infer<typeof dlqPage>['items'][number]>()
  const [commandOpen, setCommandOpen] = useState(false)
  const operate = ['owner', 'operator'].includes(session.role)
  const state = useEventPage(subscription ?? '', 'dlq', dlqPage)
  const started = useRef(false)
  const valid = z.uuid().safeParse(subscription).success
  useEffect(() => {
    if (valid && !started.current) {
      started.current = true
      void state.load(0, true)
    }
  }, [valid, state])
  return (
    <>
      <Heading title="Доставки и DLQ" />
      <form
        className="panel form"
        onSubmit={(e) => {
          e.preventDefault()
          const value = String(
            new FormData(e.currentTarget).get('subscription'),
          ).trim()
          if (z.uuid().safeParse(value).success)
            void router.push('/deliveries/' + value.toLowerCase())
          else {
            const field = e.currentTarget.elements.namedItem(
              'subscription',
            ) as HTMLInputElement
            field.setCustomValidity('Введите UUID подписки.')
            field.reportValidity()
          }
        }}
      >
        <Field title="Идентификатор подписки">
          <input
            name="subscription"
            defaultValue={subscription}
            required
            maxLength={36}
            onChange={(e) => e.currentTarget.setCustomValidity('')}
          />
        </Field>
        <button type="submit">Открыть подписку</button>
      </form>
      {subscription && !valid && <p role="alert">Введите UUID подписки.</p>}
      {valid && operate && (
        <DeliveryReplay
          subscription={subscription!}
          session={session}
          selected={selected}
          clear={() => setSelected(undefined)}
          busyChanged={setCommandOpen}
          refresh={() => {
            void state.load(0, true)
          }}
        />
      )}
      {valid && (
        <section className="panel form">
          <h2>Доставки после десяти неудачных попыток</h2>
          <PageControls
            state={state}
            label="Открыть список"
            filterForm={
              <form
                className="form"
                onSubmit={(e) => {
                  e.preventDefault()
                  const laneId = String(
                    new FormData(e.currentTarget).get('laneId'),
                  ).trim()
                  void state.load(0, true, laneId ? { laneId } : {})
                }}
              >
                <Field title="Фильтр по идентификатору потока">
                  <input
                    name="laneId"
                    pattern="0x[0-9a-f]{64}"
                    maxLength={66}
                  />
                </Field>
                <button type="submit" disabled={state.busy}>
                  Обновить список
                </button>
              </form>
            }
          />
          {state.page?.totalMatched === '0' && (
            <p>По выбранным условиям доставок в DLQ нет.</p>
          )}
          {state.page?.items.map((item) => (
            <article key={item.deliveryId} className="form">
              <h3>{explanations[item.reasonCode]}</h3>
              <dl className="facts">
                <div>
                  <dt>Доставка</dt>
                  <dd>
                    <Copy value={item.deliveryId} />
                  </dd>
                </div>
                <div>
                  <dt>Событие</dt>
                  <dd>
                    <Copy value={item.eventId} />
                  </dd>
                </div>
                <div>
                  <dt>Поток</dt>
                  <dd>
                    <Copy value={item.laneId} />
                  </dd>
                </div>
                <div>
                  <dt>Позиция</dt>
                  <dd>{item.sequence}</dd>
                </div>
                <div>
                  <dt>Всего попыток</dt>
                  <dd>{item.totalAttempts}</dd>
                </div>
                <div>
                  <dt>Поколение повтора</dt>
                  <dd>{item.replayGeneration}</dd>
                </div>
                <div>
                  <dt>Поступило в DLQ</dt>
                  <dd>
                    <time dateTime={item.openedAt}>{item.openedAt}</time>
                  </dd>
                </div>
              </dl>
              {operate && (
                <button
                  disabled={commandOpen || !!selected}
                  onClick={() => setSelected(item)}
                >
                  Повторить доставку
                </button>
              )}
            </article>
          ))}
        </section>
      )}
    </>
  )
}
