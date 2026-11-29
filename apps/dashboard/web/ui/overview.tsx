import Link from 'next/link'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/router'
import { useState } from 'react'
import { z } from 'zod'
import { consumerReceipt } from '@blobbus/config/publication'
import { call, detail, draft, useRead, type Session } from './api'
import { ErrorBox, Loading } from './shared'
import { JobDelivery } from './job-delivery'
import { DispatchComparison } from './dispatch-comparison'

const SignatureExperiment = dynamic(() => import('./signature-experiment'), {
  loading: () => <Loading />,
})
const examples = [
  {
    view: 'delivery',
    title: 'Дошёл ли заказ?',
    action: 'Посмотреть квитанцию',
    icon: 'store',
  },
  {
    view: 'signature',
    title: 'А если поменять заказ?',
    action: 'Попробовать подмену',
    icon: 'verify',
  },
  {
    view: 'cost',
    title: 'Зачем собирать в пакет?',
    action: 'Сравнить расходы',
    icon: 'chain',
  },
]
function PublishedJob({ id, s }: { id: string; s: Session }) {
  const r = useRead(() => call('jobs/drafts/' + id, detail), id)
  if (r.error) return <ErrorBox message={r.error} />
  if (!r.data) return <Loading />
  const d = r.data.draft
  if (!d.publishedEventId)
    return <p>Для этого задания пока нет опубликованного события.</p>
  return (
    <>
      <JobDelivery
        key={id}
        draftId={id}
        eventId={d.publishedEventId}
        showConsumer={
          s.scopes.includes('deliveries:read') &&
          ['owner', 'operator', 'viewer'].includes(s.role)
        }
        publication={r.data.publicationStatus}
        onRefresh={r.refreshMetadata}
      />
      <div className="demo-foot">
        <Link href={'/jobs/' + id}>Открыть карточку заказа →</Link>
      </div>
    </>
  )
}
function DeliveryExample({ s, appId }: { s: Session; appId: string }) {
  const canReadReceipt =
    s.scopes.includes('deliveries:read') &&
    ['owner', 'operator', 'viewer'].includes(s.role)
  const r = useRead(
    async () => {
      const page = await call(
        'jobs/drafts?' +
          new URLSearchParams({ appId, state: 'PUBLISHED', limit: '50' }),
        z.object({ items: z.array(draft) }),
      )
      // Offer a confirmed example without querying the entire draft archive.
      const candidates = Array.from(
        new Set([...page.items.slice(0, 3), ...page.items.slice(-1)]),
      )
      const receipts = canReadReceipt
        ? await Promise.allSettled(
            candidates.map((j) =>
              call('jobs/drafts/' + j.draftId + '/consumer', consumerReceipt),
            ),
          )
        : []
      const confirmed = receipts.findIndex(
        (r) =>
          r.status === 'fulfilled' &&
          r.value.state === 'APPLIED' &&
          r.value.acknowledged,
      )
      return { ...page, recommended: candidates[confirmed]?.draftId }
    },
    appId + ':' + canReadReceipt,
  )
  const [selected, setSelected] = useState('')
  const jobs = r.data?.items ?? [],
    d =
      jobs.find((x) => x.draftId === (selected || r.data?.recommended)) ??
      jobs[0]
  return (
    <>
      <div className="example-selector">
        <div>
          <p className="demo-source">Данные вашей установки</p>
          <h2>Проверить доставку</h2>
        </div>
        {d && (
          <label className="demo-select">
            Опубликованное задание
            <select
              value={d.draftId}
              onChange={(e) => setSelected(e.target.value)}
            >
              {jobs.map((j) => (
                <option key={j.draftId} value={j.draftId}>
                  {j.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <ErrorBox message={r.error} />
      {!r.data && !r.error && <Loading />}
      {d ? (
        <PublishedJob key={d.draftId} id={d.draftId} s={s} />
      ) : (
        r.data && (
          <div className="demo-sheet">
            <h3>Первый заказ ещё не опубликован</h3>
            <p>После публикации здесь появятся его маршрут и квитанция.</p>
            <Link href="/jobs">Открыть задания →</Link>
          </div>
        )
      )}
    </>
  )
}
export function Overview({
  s,
  appId,
  catalogError,
}: {
  s: Session
  appId?: string
  catalogError?: string
}) {
  const router = useRouter()
  const visible = examples.filter(
    (x) => x.view !== 'cost' || s.scopes.includes('benchmarks:read'),
  )
  const active =
    visible.find((x) => x.view === router.query.view) ?? visible[0]!
  return (
    <div className="showcase">
      {active.view === 'delivery' && (
        <header className="demo-intro">
          <div>
            <p className="demo-source">BlobBus · Доставка между системами</p>
            <h1>
              Заказ отправлен.
              <br />
              Как узнать, что он дошёл?
            </h1>
            <p>
              Вы отправляете заказ на расчёт в другую организацию. У каждой
              стороны своя база. BlobBus передаёт подписанный заказ и позволяет
              сверить, что отправили вы и что сохранил получатель.
            </p>
          </div>
          <div className="proof-art" aria-hidden="true">
            <div className="proof-order">
              <b>Заказ на расчёт</b>
              <i />
              <i />
            </div>
            <div className="proof-slip">
              <span>✓</span>
              <div>
                <b>Квитанция</b>
                <small>После сохранения</small>
              </div>
            </div>
          </div>
        </header>
      )}
      <nav className="demo-choices" aria-label="Что проверить">
        {visible.map((x) => (
          <Link
            key={x.view}
            href={{ pathname: '/overview', query: { view: x.view } }}
            scroll={false}
            aria-current={active.view === x.view ? 'page' : undefined}
          >
            <span className={'choice-symbol ico-' + x.icon} aria-hidden="true">
              <i />
            </span>
            <span>
              <strong>{x.title}</strong>
              <small>{x.action} →</small>
            </span>
          </Link>
        ))}
      </nav>
      {active.view === 'signature' ? (
        <SignatureExperiment />
      ) : active.view === 'cost' ? (
        <DispatchComparison />
      ) : !s.scopes.includes('jobs:read') ||
        !s.scopes.includes('events:read') ? (
        <div className="demo-sheet">
          <p>
            Для просмотра рабочего заказа нужны права на задания и события. Опыт
            с подписью доступен выше.
          </p>
        </div>
      ) : catalogError ? (
        <ErrorBox message={catalogError} />
      ) : appId ? (
        <DeliveryExample s={s} appId={appId} />
      ) : (
        <Loading />
      )}
    </div>
  )
}
