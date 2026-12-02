import { useState } from 'react'
import { z } from 'zod'
import { call, useRead, type Session } from './api'
import { Copy, ErrorBox, SnapshotStatus } from './shared'
import { useActivePolling } from './use-active-polling'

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

/** Connection details stay available without occupying the working canvas. */
export function DeploymentContext({ session }: { session: Session }) {
  const [open, setOpen] = useState(false)
  const r = useRead(() => call('deployment-context', deployment), session.userId + session.authRevision)
  useActivePolling(r.refreshMetadata, session.userId, !!r.error, open)
  return <details className={'connection-menu' + (r.stale || r.error ? ' is-stale' : '')}
    open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary aria-label="Подключение и источники данных">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 21h8M12 16v5M7 9h10"/></svg>
      Подключение
      {(r.stale || r.error) && <span className="connection-alert" aria-label="Требует внимания">!</span>}
    </summary>
    <div className="connection-popover" aria-label="Контекст сети и источников">
      <div className="paneltitle"><h2>Подключение</h2><button className="quiet" onClick={() => setOpen(false)} aria-label="Закрыть подключение">Закрыть</button></div>
      {r.data ? <>
        <dl className="facts">
          <div><dt>Сеть Ethereum</dt><dd>Chain ID {r.data.chainId}</dd></div>
          <div><dt>Отправка</dt><dd>{r.data.publisherConfigured ? 'Сервис настроен' : 'Не подключена'}</dd></div>
          <div><dt>Проверка событий</dt><dd>{r.data.readerConfigured ? 'Сервис настроен' : 'Не подключена'}</dd></div>
        </dl>
        <details><summary>Идентификаторы и источник проверки</summary>
          <dl className="connection-identifiers">
            <dt>Registry</dt><dd><Copy value={r.data.registry} /></dd>
            <dt>Приложение</dt><dd><Copy value={r.data.appId} /></dd>
            <dt>SHA-256 манифеста</dt><dd><Copy value={r.data.manifestSha256} /></dd>
            <dt>Источник проверки цепочки</dt><dd>{r.data.canonicalitySource === 'CONFIGURED_READER_RPC'
              ? 'RPC независимого reader' + (r.data.rpcSourceId ? ' · ' + r.data.rpcSourceId : '') : 'Не подключён'}</dd>
          </dl>
          <p className="muted">Параметры подключения не подтверждают финальность конкретного события. Его состояние показано в карточке.</p>
        </details>
      </> : !r.error && <p>Загрузка подключения…</p>}
      <SnapshotStatus lastSuccessAt={r.lastSuccessAt} stale={r.stale} />
      <ErrorBox message={r.error} />
      {r.error && <button onClick={r.refresh}>Проверить подключение</button>}
    </div>
  </details>
}
