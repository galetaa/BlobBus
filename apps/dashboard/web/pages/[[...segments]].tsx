import { PublicationDetail, RetrievalIssues } from '../ui/publication-detail'
import { PublisherBatch } from '../ui/publisher-batch'
import { Attempts, AttemptDetail } from '../ui/attempts'
import { SchedulerFlush } from '../ui/scheduler-flush'
import { ActivePolicy } from '../ui/active-policy'
import { DeliveryFailures } from '../ui/delivery-failures'
import { LaneCatalogue } from '../ui/lane-catalogue'
import { LaneDetail } from '../ui/lane'
import { BenchmarkList, BenchmarkResult } from '../ui/benchmarks'
import { Workspaces } from '../ui/workspaces'
import { CheckpointDetail } from '../ui/checkpoints'
import { EventSearch, EventDetail } from '../ui/events'
import Head from 'next/head'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useState } from 'react'
import type { GetServerSideProps } from 'next'
import {
  ApiError,
  call,
  catalog,
  empty,
  roles,
  session,
  useRead,
  type Session,
} from '../ui/api'
import { Copy, ErrorBox, Heading, Loading } from '../ui/shared'
import { Keys } from '../ui/keys'
import { Login, Profile, Users } from '../ui/accounts'
import { JobDetail, JobForm, JobList } from '../ui/jobs'
type Environment = { name: string; profile: string; localHttp: boolean }
export const getServerSideProps: GetServerSideProps<Environment> = async ({
  req,
}) => ({
  props: {
    name: decodeURIComponent(String(req.headers['x-bb-ui-name'])),
    profile: String(req.headers['x-bb-ui-profile']),
    localHttp: req.headers['x-bb-ui-local-http'] === 'true',
  },
})
export default function Dashboard(environment: Environment) {
  const [s, set] = useState<Session | null>(),
    [error, setError] = useState(''),
    [tick, refresh] = useState(0),
    [expired, setExpired] = useState(false)
  useEffect(() => {
    const invalid = () => setExpired(true)
    window.addEventListener('bb-session-expired', invalid)
    return () => window.removeEventListener('bb-session-expired', invalid)
  }, [])
  useEffect(() => {
    let active = true
    call('auth/session', session).then(
      (v) => {
        if (active) set(v)
      },
      (e) => {
        if (!active) return
        if (e instanceof ApiError && e.status === 401) set(null)
        else setError(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [tick])
  return (
    <>
      <Head>
        <title>BlobBus · Панель управления</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>
      {error ? (
        <main>
          <ErrorBox message={error} />
          <button
            onClick={() => {
              setError('')
              refresh(tick + 1)
            }}
          >
            Повторить
          </button>
        </main>
      ) : s === undefined ? (
        <main className="login">
          <Loading />
        </main>
      ) : s === null ? (
        <Login onSuccess={set} environment={environment} />
      ) : (
        <>
          {expired && (
            <>
              <p className="err" role="alert">
                Сессия завершилась. Войдите, чтобы продолжить работу.
              </p>
              <Login
                environment={environment}
                onSuccess={(v) => {
                  set(v)
                  setExpired(false)
                }}
              />
            </>
          )}
          <div hidden={expired}>
            <Workspace
              key={s.userId + s.authRevision}
              sessionActive={!expired}
              s={s}
              exit={() => {
                setExpired(false)
                set(null)
              }}
              environment={environment}
            />
          </div>
        </>
      )}
    </>
  )
}
function Workspace({
  sessionActive,
  s,
  exit,
  environment,
}: {
  sessionActive: boolean
  s: Session
  exit: () => void
  environment: Environment
}) {
  const router = useRouter(),
    segments = router.query.segments ?? [],
    [route, id, mode] = typeof segments === 'string' ? [segments] : segments
  const readJobs = s.scopes.includes('jobs:read')
  const home = readJobs
    ? 'jobs'
    : s.scopes.includes('benchmarks:read')
      ? 'benchmarks'
      : s.scopes.includes('events:read')
        ? 'events'
        : 'profile'
  const section = !route || route === 'overview' ? home : route
  const attemptsPage =
    section === 'events' && (id === 'attempts' || id === 'batch')
  const inspect =
    s.scopes.includes('operations:read') &&
    ['owner', 'operator', 'viewer'].includes(s.role)
  const deliveryPage = section === 'deliveries'
  const readDeliveries =
    s.scopes.includes('deliveries:read') &&
    ['owner', 'operator', 'viewer'].includes(s.role)
  const eventPage = section === 'events' && s.scopes.includes('events:read')
  const policyPage =
    section === 'streams' && id === 'policy' && s.scopes.includes('config:read')
  const canFlush =
    s.scopes.includes('scheduler:operate') &&
    ['owner', 'operator'].includes(s.role)
  const dispatchPage = section === 'streams' && id === 'dispatch'
  const c = useRead(
      () =>
        deliveryPage || eventPage || policyPage || dispatchPage || attemptsPage
          ? Promise.resolve(null)
          : call('jobs/catalog', catalog),
      s.userId +
        String(
          deliveryPage ||
            eventPage ||
            policyPage ||
            dispatchPage ||
            attemptsPage,
        ),
    ),
    [nav, setNav] = useState(false),
    [error, setError] = useState('')
  const links = [
    ...(readJobs ? [['jobs', 'Задания']] : []),
    ['workspaces', 'Рабочие пространства'],
    ['streams', 'Потоки'],
    ...(s.scopes.includes('config:read')
      ? [['streams/policy', 'Действующая политика']]
      : []),
    ...(canFlush ? [['streams/dispatch', 'Проверка отправки']] : []),
    ...(s.scopes.includes('benchmarks:read')
      ? [['benchmarks', 'Benchmark Lab']]
      : []),
    ...(s.scopes.includes('events:read')
      ? [['events', 'События и восстановление']]
      : []),
    ...(readDeliveries ? [['deliveries', 'Доставки и DLQ']] : []),
    ...(inspect ? [['events/attempts', 'Отправки']] : []),
    ...(s.role === 'owner'
      ? [
          ['users', 'Пользователи'],
          ['api-keys', 'Ключи API'],
        ]
      : []),
    ['profile', 'Профиль'],
  ]
  const navigationPath = attemptsPage
    ? 'events/attempts'
    : policyPage
      ? 'streams/policy'
      : dispatchPage
        ? 'streams/dispatch'
        : section
  const label = links.find((x) => x[0] === navigationPath)?.[1] ?? 'Страница'
  return (
    <div className="shell">
      <a className="skip" href="#content">
        К содержимому
      </a>
      <aside className={'sidebar ' + (nav ? 'open' : '')}>
        <div className="brand">
          <b aria-hidden="true">B</b>BlobBus
        </div>
        <button
          className="menu"
          aria-expanded={nav}
          onClick={() => setNav(!nav)}
        >
          Меню
        </button>
        <nav aria-label="Основная навигация">
          {links.map(([path, name]) => (
            <Link
              key={path}
              href={'/' + path}
              aria-current={navigationPath === path ? 'page' : undefined}
              onClick={() => setNav(false)}
            >
              {name}
            </Link>
          ))}
        </nav>
        <div className="identity">
          <strong>{s.displayName}</strong>
          <small>{roles[s.role]}</small>
          <button
            onClick={async () => {
              try {
                await call(
                  'auth/logout',
                  empty,
                  'POST',
                  {},
                  { 'x-csrf-token': s.csrfToken },
                )
                exit()
              } catch (e) {
                setError((e as Error).message)
              }
            }}
          >
            Выйти
          </button>
        </div>
      </aside>
      <main id="content">
        <header className="crumb">
          <span>{environment.name}</span>
          <span aria-hidden="true">/</span>
          <strong>{label}</strong>
          <small className="network">
            {environment.profile}
            {environment.localHttp && ' · HTTP без шифрования'}
            {c.data && ' · Chain ' + c.data.chainId}
          </small>
        </header>
        <div className="workspace">
          <ErrorBox message={error} />
          {attemptsPage ? (
            inspect ? (
              mode ? (
                id === 'batch' ? (
                  <PublisherBatch s={s} id={mode} />
                ) : (
                  <AttemptDetail s={s} id={mode} />
                )
              ) : (
                <Attempts s={s} />
              )
            ) : (
              <ErrorBox message="Для просмотра отправок требуется право operations:read." />
            )
          ) : deliveryPage ? (
            readDeliveries ? (
              <DeliveryFailures
                session={s}
                key={s.userId + s.authRevision + (id ?? '')}
                subscription={id}
              />
            ) : (
              <ErrorBox message="Для просмотра требуется право deliveries:read." />
            )
          ) : dispatchPage ? (
            canFlush ? (
              <SchedulerFlush s={s} />
            ) : (
              <ErrorBox message="Для проверки отправки требуется право scheduler:operate." />
            )
          ) : section === 'streams' && id === 'policy' ? (
            policyPage ? (
              <ActivePolicy s={s} />
            ) : (
              <ErrorBox message="Для просмотра политики требуется право config:read." />
            )
          ) : section === 'api-keys' && s.role === 'owner' ? (
            <Keys
              localDemo={environment.profile === 'local-demo'}
              s={s}
              {...(c.data ? { c: c.data } : {})}
            />
          ) : section === 'benchmarks' &&
            s.scopes.includes('benchmarks:read') ? (
            id ? (
              <BenchmarkResult key={s.userId + id} id={id} s={s} />
            ) : (
              <BenchmarkList s={s} />
            )
          ) : section === 'profile' ? (
            <Profile s={s} exit={exit} />
          ) : section === 'events' && s.scopes.includes('events:read') ? (
            id === 'publications' && !mode ? (
              <RetrievalIssues key={s.userId + s.authRevision} />
            ) : id === 'lanes' && !mode ? (
              <LaneCatalogue key={s.userId + s.authRevision} />
            ) : id === 'lane' && mode ? (
              <LaneDetail
                key={s.userId + s.authRevision + mode}
                id={mode}
                showCursors={readDeliveries}
              />
            ) : id === 'publication' && mode ? (
              <PublicationDetail
                session={s}
                key={s.userId + s.authRevision + mode}
                id={mode}
              />
            ) : id === 'checkpoint' && mode ? (
              <CheckpointDetail id={mode} />
            ) : id ? (
              <EventDetail
                key={s.userId + s.authRevision + id}
                id={id}
                canReadContent={
                  sessionActive && s.scopes.includes('payload:read')
                }
              />
            ) : (
              <EventSearch
                key={s.userId + s.authRevision}
                inspectAttempts={inspect}
              />
            )
          ) : c.error ? (
            <>
              <ErrorBox message={c.error} />
              <button onClick={c.refresh}>Повторить</button>
            </>
          ) : !c.data ? (
            <Loading />
          ) : section === 'workspaces' ? (
            <Workspaces s={s} c={c.data} {...(id ? { eventId: id } : {})} />
          ) : section === 'jobs' ? (
            id === 'new' ? (
              <JobForm s={s} c={c.data} />
            ) : id ? (
              <JobDetail key={id + mode} s={s} c={c.data} id={id} mode={mode} />
            ) : (
              <JobList s={s} c={c.data} active={sessionActive} />
            )
          ) : section === 'users' && s.role === 'owner' ? (
            <Users s={s} c={c.data} />
          ) : section === 'streams' ? (
            <>
              <Heading title="Потоки" />
              <section className="panel form">
                <h2>Конфигурация установки</h2>
                <p>Ethereum · Chain ID {c.data.chainId}</p>
                <h3>Registry</h3>
                <Copy value={c.data.registry} />
                <h3>Приложение</h3>
                <Copy value={c.data.appId} />
              </section>
              {c.data.lanes.map((l) => (
                <section
                  className="panel form"
                  key={l.producer + l.producerEpoch + l.streamId}
                >
                  <h2>Поток производителя</h2>
                  <Copy value={l.streamId} />
                  <p>
                    Эпоха {l.producerEpoch} · Классы{' '}
                    {l.serviceClasses.join(', ')}
                  </p>
                  <Copy value={l.producer} />
                </section>
              ))}
            </>
          ) : (
            <>
              <Heading title="Страница недоступна" />
              <Link href="/jobs">К заданиям</Link>
            </>
          )}
        </div>
      </main>
    </div>
  )
}
