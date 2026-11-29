import { useEffect, useRef } from 'react'
import { z } from 'zod'
import { call, short, useRead, type Session } from './api'
import { Copy, ErrorBox, SnapshotStatus } from './shared'

const deployment = z.object({
  appId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  chainId: z.string().regex(/^[1-9][0-9]*$/),
  registry: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  manifestSha256: z.string().regex(/^(?:0x)?[0-9a-f]{64}$/i),
  source: z.literal('APPLICATION_MANIFEST'),
  canonicalitySource: z.enum(['CONFIGURED_READER_RPC', 'NOT_CONFIGURED']),
  rpcSourceId: z.string().max(96).nullable(),
  observedAt: z.iso.datetime(),
  readerConfigured: z.boolean(),
  publisherConfigured: z.boolean(),
  requestId: z.string(),
})

export function DeploymentContext({ session, profile }: { session: Session; profile: string }) {
  const r = useRead(() => call('deployment-context', deployment), session.userId + session.authRevision)
  const latest = useRef(r)
  latest.current = r
  useEffect(() => {
    let timer: number, delay = 5000
    const poll = () => {
      if (document.visibilityState === 'visible') {
        latest.current.refreshMetadata()
        delay = latest.current.error ? Math.min(60000, delay * 2) : 5000
      }
      timer = window.setTimeout(poll, delay)
    }
    timer = window.setTimeout(poll, delay)
    return () => window.clearTimeout(timer)
  }, [session.userId, session.authRevision])
  const local = ['local-demo', 'local-full', 'course-demo'].includes(profile)
  return <section className={'deployment-context' + (r.stale ? ' is-stale' : '')} aria-label="Контекст сети и источников">
    <div className="deployment-summary">
      <span className="deployment-kind">{local ? 'Локальный стенд' : 'Рабочий стенд'}</span>
      {r.data ? <>
        <span>Chain ID <strong>{r.data.chainId}</strong></span>
        <span>Registry <code title={r.data.registry}>{short(r.data.registry)}</code></span>
        <span className="deployment-connection">{r.stale ? 'Связь с BFF потеряна' : 'BFF доступен'}</span>
      </> : <span>{r.error ? 'Контекст недоступен' : 'Загрузка контекста…'}</span>}
    </div>
    {r.data && <details className="deployment-details">
      <summary>Источники и точные идентификаторы</summary>
      <p>Контекст взят из манифеста приложения. Наличие настроенного сервиса не подтверждает его текущее состояние или финальность событий.</p>
      <dl className="facts">
        <dt>Registry</dt><dd><Copy value={r.data.registry} /></dd>
        <dt>Приложение</dt><dd><Copy value={r.data.appId} /></dd>
        <dt>SHA-256 манифеста</dt><dd><Copy value={r.data.manifestSha256} /></dd>
        <dt>Источник canonicality</dt><dd>{r.data.canonicalitySource === 'CONFIGURED_READER_RPC'
          ? 'RPC, настроенный для независимого reader' + (r.data.rpcSourceId ? ' · ' + r.data.rpcSourceId : '')
          : 'Reader не подключён'}</dd>
        <dt>Publisher</dt><dd>{r.data.publisherConfigured ? 'Подключён в конфигурации' : 'Не подключён'}</dd>
        <dt>Источник измерений</dt><dd>Указан у каждого результата: модель, локальная сеть или testnet.</dd>
      </dl>
    </details>}
    <SnapshotStatus lastSuccessAt={r.lastSuccessAt} stale={r.stale} />
    <ErrorBox message={r.error} />
    {r.error && <button className="quiet" onClick={r.refresh}>Повторить чтение контекста</button>}
  </section>
}
