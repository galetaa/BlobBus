import { PublicationDetail, RetrievalIssues } from '../ui/publication-detail'
import { PublisherBatch } from '../ui/publisher-batch'
import { Attempts, AttemptDetail } from '../ui/attempts'
import { SchedulerFlush } from '../ui/scheduler-flush'
import { ActivePolicy } from '../ui/active-policy'
import { DeliveryFailures } from '../ui/delivery-failures'
import { LaneCatalogue } from '../ui/lane-catalogue'
import { LaneDetail } from '../ui/lane'
import { BenchmarkList, BenchmarkResult } from '../ui/benchmarks'
import { BenchmarkNetworkResult } from '../ui/benchmark-network'
import { ResearchLab, ResearchRun } from '../ui/benchmark-research'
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
import { DeploymentContext } from '../ui/deployment-context'
import { confirmPendingChanges } from '../ui/unsaved-changes'
type Environment = { name: string; profile: string; localHttp: boolean }
export const getServerSideProps: GetServerSideProps<Environment> = async ({
  req, params,
}) => {
  const segments = params?.segments
  const first = Array.isArray(segments) ? segments[0] : segments
  if (!first || ['method', 'overview', 'home'].includes(first))
    return { redirect: { destination: '/jobs', permanent: false } }
  return { props: {
    name: decodeURIComponent(String(req.headers['x-bb-ui-name'])),
    profile: String(req.headers['x-bb-ui-profile']),
    localHttp: req.headers['x-bb-ui-local-http'] === 'true',
  } }
}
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
        <title>BlobBus</title>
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
  const section = !route || ['method', 'overview', 'home'].includes(route) ? 'jobs' : route
  const attemptsPage =
    section === 'events' && (id === 'attempts' || id === 'batch')
  const inspect =
    s.scopes.includes('operations:read') &&
    ['owner', 'operator', 'viewer'].includes(s.role)
  const deliveryPage = section === 'deliveries'
  const readDeliveries =
    s.scopes.includes('deliveries:read') &&
    ['owner', 'operator', 'viewer'].includes(s.role)
  const policyPage =
    section === 'streams' && id === 'policy' && s.scopes.includes('config:read')
  const canFlush =
    s.scopes.includes('scheduler:operate') &&
    ['owner', 'operator'].includes(s.role)
  const dispatchPage = section === 'streams' && id === 'dispatch'
  const needsCatalog = (section === 'jobs' && readJobs) ||
    ['workspaces', 'users', 'api-keys'].includes(section) ||
    (section === 'streams' && !policyPage && !dispatchPage)
  const c = useRead(
      () => needsCatalog ? call('jobs/catalog', catalog) : Promise.resolve(null),
      s.userId + String(needsCatalog),
    ),
    [nav, setNav] = useState(false),
    [toolsOpen, setToolsOpen] = useState(false),
    [error, setError] = useState('')
  useEffect(() => {
    if (section === 'jobs' && !readJobs)
      void router.replace(s.scopes.includes('benchmarks:read') ? '/benchmarks' : '/profile')
  }, [section, readJobs, router, s.scopes])
  const links = [
    ...(readJobs ? [['jobs', 'Задания']] : []),
    ...(s.scopes.includes('events:read') ? [['events', 'События']] : []),
    ...(s.scopes.includes('benchmarks:read') ? [['benchmarks', 'Исследования']] : []),
    ['workspaces', 'Общие данные'],
    ['streams', 'Потоки'],
    ...(s.scopes.includes('config:read')
      ? [['streams/policy', 'Политика отправки']]
      : []),
    ...(canFlush ? [['streams/dispatch', 'Проверка отправки']] : []),
    ...(readDeliveries ? [['deliveries', 'Проблемы доставки']] : []),
    ...(inspect ? [['events/attempts', 'Отправки']] : []),
    ...(s.role === 'owner'
      ? [
          ['users', 'Пользователи'],
          ['api-keys', 'Ключи API'],
        ]
      : []),
    ['profile', 'Мой профиль'],
  ]
  const navigationPath = attemptsPage
    ? 'events/attempts'
    : policyPage
      ? 'streams/policy'
      : dispatchPage
        ? 'streams/dispatch'
        : section
  const label = links.find((x) => x[0] === navigationPath)?.[1] ?? 'Страница'
  const groups = [
    { title: 'Рабочая область', paths: ['jobs', 'events', 'benchmarks', 'workspaces'] },
    { title: 'Управление', paths: ['streams/policy', 'users'] },
  ]
  const toolPaths = ['streams', 'streams/dispatch', 'deliveries', 'events/attempts', 'api-keys']
  useEffect(() => {
    if (['streams', 'streams/dispatch', 'deliveries', 'events/attempts', 'api-keys'].includes(navigationPath)) setToolsOpen(true)
  }, [navigationPath])
  return (
    <div className="shell workbench-shell">
      <a className="skip" href="#content">
        К содержимому
      </a>
      <aside className={'sidebar ' + (nav ? 'open' : '')}>
        <Link href={readJobs ? '/jobs' : s.scopes.includes('benchmarks:read') ? '/benchmarks' : '/profile'} className="brand" onClick={() => setNav(false)}>
          <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><rect x="1" y="1" width="30" height="30" rx="8" fill="currentColor" opacity=".12" /><g fill="currentColor"><rect x="8" y="8" width="6" height="6" rx="1.5" /><rect x="18" y="8" width="6" height="6" rx="1.5" /><rect x="8" y="18" width="6" height="6" rx="1.5" /><rect x="18" y="18" width="6" height="6" rx="1.5" /></g></svg>
          <span>BlobBus</span>
        </Link>
        <button
          className="menu"
          aria-expanded={nav}
          onClick={() => setNav(!nav)}
        >
          Меню
        </button>
        <nav aria-label="Основная навигация">
          {groups.map((group) => <div className="nav-section" key={group.title}>
            <span className="nav-section-label">{group.title}</span>
            {links.filter(([path]) => group.paths.includes(path!)).map(([path, name]) => (
              <Link key={path} href={'/' + path} aria-current={navigationPath === path ? 'page' : undefined} onClick={() => setNav(false)}>
                <NavIcon path={path!} /><span>{name}</span>
              </Link>
            ))}
          </div>)}
          <details className="nav-tools" open={toolsOpen} onToggle={(e) => setToolsOpen(e.currentTarget.open)}>
            <summary>Инструменты</summary>
            {links.filter(([path]) => toolPaths.includes(path!)).map(([path, name]) => (
              <Link key={path} href={'/' + path} aria-current={navigationPath === path ? 'page' : undefined} onClick={() => setNav(false)}>
                <NavIcon path={path!} /><span>{name}</span>
              </Link>
            ))}
          </details>
        </nav>
        <div className="identity">
          <Link href="/profile" className="identity-name" onClick={() => setNav(false)}><span className="avatar" aria-hidden="true">{s.displayName.slice(0, 1).toUpperCase()}</span><strong>{s.displayName}</strong></Link>
          <small>{roles[s.role]}</small>
          <button
            onClick={async () => {
              if (!confirmPendingChanges()) return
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
          <span>Рабочая область</span>
          <span aria-hidden="true">/</span>
          <strong>{label}</strong>
          <DeploymentContext session={s} />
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
            id === 'research' ? (
              mode ? <ResearchRun key={s.userId + mode} id={mode} s={s} /> : <ResearchLab key={s.userId + s.authRevision} s={s} />
            ) : id === 'network' && mode ? (
              <BenchmarkNetworkResult key={s.userId + mode} id={mode} s={s} />
            ) : id ? (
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
              <JobDetail key={id + mode} s={s} c={c.data} id={id} mode={mode} active={sessionActive} />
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

function NavIcon({ path }: { path: string }) {
  const drawings: Record<string, string> = {
    method: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    benchmarks: 'M4 20V10M12 20V4M20 20v-8',
    jobs: 'M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h5',
    streams: 'M3 6h10M3 12h14M3 18h10M13 3l3 3-3 3M17 9l3 3-3 3M13 15l3 3-3 3',
    'streams/policy': 'M5 4v16M12 4v16M19 4v16M2 9h6M9 15h6M16 8h6',
    'streams/dispatch': 'M4 4l17 8-17 8 4-8zM8 12h13',
    events: 'M12 3l8 4v6c0 4-4 7-8 9-4-2-8-5-8-9V7zM8 12l3 3 5-6',
    deliveries: 'M4 5h16v13H4zM4 9h16M8 14h4M16 14h1',
    'events/attempts': 'M3 12h4l3-7 4 14 3-7h4',
    workspaces: 'M3 4h8v7H3zM14 4h7v7h-7zM3 14h8v7H3zM14 14h7v7h-7z',
    users: 'M9 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21v-2a7 7 0 0 1 14 0v2M17 5a3 3 0 0 1 0 6M19 15a5 5 0 0 1 3 5',
    'api-keys': 'M9 14a5 5 0 1 1 1-7l11 0v5h-4v3h-4v-3',
    profile: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21v-2a8 8 0 0 1 16 0v2',
  }
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={drawings[path] ?? drawings.method} /></svg>
}
