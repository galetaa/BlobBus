import Link from 'next/link'
import { MethodArrow } from './method-icons'
import { policyView } from '@blobbus/config/policy-view'
import { call, date, useRead, type Session } from './api'
import { ErrorBox, Loading, SnapshotStatus } from './shared'
import { MethodDiagram } from './method-diagram'
import { MethodEvidence } from './method-evidence'

export function MethodOverview({ s }: { s: Session }) {
  const jobs = s.scopes.includes('jobs:read')
  return (
    <div className="method-workbench">
      <section className="method-hero">
        <div className="method-hero-copy">
          <p className="method-eyebrow"><span /> Подписанные события · адаптивная доставка</p>
          <h1>Стоимость и сроки.<br /><em>Одно решение.</em></h1>
          <p className="method-hero-description">BlobBus выбирает, <strong>что отправить, когда и каким транспортом</strong>. Стоимость пакета, сроки событий и доли производителей рассматриваются вместе — а результат проверяется независимо.</p>
          <div className="method-hero-actions">
            {s.scopes.includes('benchmarks:read') ? <Link className="primary" href="#method-evidence-title">Исследовать результат <MethodArrow direction="down-right" /></Link> : <a className="primary" href="#method-engine-title">Разобрать метод <MethodArrow direction="down-right" /></a>}
            {jobs && <Link className="method-text-link" href="/jobs">Перейти к заданиям <MethodArrow direction="right" /></Link>}
          </div>
        </div>
        <div className="method-hero-art" aria-hidden="true">
          <svg viewBox="0 0 400 380" focusable="false">
            <defs><pattern id="method-grid" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="currentColor" opacity=".2" /></pattern><linearGradient id="method-core-fill" x1="0" y1="0" x2="1" y2="1"><stop stopColor="#165b55" /><stop offset="1" stopColor="#0a3335" /></linearGradient></defs>
            <rect width="400" height="380" fill="url(#method-grid)" />
            <g className="method-art-paths" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M28 80H125Q148 80 148 108V152" /><path d="M28 190H128" /><path d="M28 300H125Q148 300 148 274V228" /><path d="M230 152V108Q230 80 258 80H376" /><path d="M230 228V274Q230 300 258 300H376" /></g>
            <g fill="#d9a65b"><rect x="40" y="70" width="20" height="20" rx="4" /><rect x="76" y="70" width="20" height="20" rx="4" /></g>
            <g fill="#62a69a"><rect x="40" y="180" width="20" height="20" rx="4" /><rect x="76" y="180" width="20" height="20" rx="4" /></g>
            <g fill="#8e9ca2"><rect x="40" y="290" width="20" height="20" rx="4" /><rect x="76" y="290" width="20" height="20" rx="4" /></g>
            <rect x="116" y="116" width="148" height="148" rx="32" fill="#f0f5ed" stroke="#aabdb7" /><rect x="128" y="128" width="124" height="124" rx="25" fill="url(#method-core-fill)" />
            <g fill="#ecf2cf"><path d="M163 159h22v22h-22zM195 159h22v22h-22zM163 191h22v22h-22zM195 191h22v22h-22z" /></g>
            <g fill="#fff" stroke="#7c9b94"><rect x="294" y="56" width="62" height="48" rx="10" /><rect x="294" y="276" width="62" height="48" rx="10" /></g>
            <g fill="#17665d"><rect x="306" y="68" width="10" height="10" rx="2" /><rect x="322" y="68" width="10" height="10" rx="2" /><rect x="338" y="68" width="8" height="10" rx="2" /><rect x="306" y="84" width="40" height="7" rx="2" /><path d="M307 288h36v3h-36zM307 297h25v3h-25zM307 306h31v3h-31z" /></g>
            <circle cx="230" cy="80" r="5" fill="#17665d" /><circle cx="230" cy="300" r="5" fill="#d9a65b" />
          </svg>
          <div className="method-art-caption"><span>Порядок</span><span>Время</span><span>Цена</span></div>
        </div>
      </section>
      <div className="method-principles">
        <div><span>01</span><p><strong>Адаптивное пакетирование</strong>Решение зависит от очереди и текущей цены.</p></div>
        <div><span>02</span><p><strong>Защита от вытеснения</strong>Срочность и справедливая доля учитываются раздельно.</p></div>
        <div><span>03</span><p><strong>Независимая проверка</strong>Доставка подтверждается после проверки и применения.</p></div>
      </div>
      {s.scopes.includes('benchmarks:read') ? <MethodEvidence s={s} /> : <section className="method-evidence"><p className="method-eyebrow">Исследовательский контур</p><h2>Результаты доступны по роли</h2><p className="method-intro">Для доступа к сохранённым сравнениям требуется право benchmarks:read. Вы можете работать с разрешёнными заданиями и проверять их путь доставки.</p></section>}
      <MethodDiagram />
      {s.scopes.includes('config:read') && <MethodPolicy s={s} />}
      <section className="method-next" aria-labelledby="method-next-title">
        <div><p className="method-eyebrow">От метода к действию</p><h2 id="method-next-title">Проследите событие целиком</h2><p>Задание — предметный пример. Его публикация связывает локальное действие, подписанное событие, отправку в сеть и независимое применение.</p></div>
        <div className="method-next-actions">
          {jobs && <Link href={s.scopes.includes('jobs:write') ? '/jobs/new' : '/jobs'}><strong>{s.scopes.includes('jobs:write') ? 'Создать задание' : 'Открыть задания'}</strong><span>Источник подписанного события <MethodArrow direction="up-right" /></span></Link>}
          {s.scopes.includes('events:read') && <Link href="/events"><strong>Проверить доставку</strong><span>Подпись, данные и финальность <MethodArrow direction="up-right" /></span></Link>}
          {s.scopes.includes('config:read') && <Link href="/streams/policy"><strong>Разобрать политику</strong><span>Сроки, веса и бюджет <MethodArrow direction="up-right" /></span></Link>}
        </div>
      </section>
    </div>
  )
}

function MethodPolicy({ s }: { s: Session }) {
  const read = useRead(() => call('policy-versions/current', policyView), s.userId + '/' + s.authRevision)
  const p = read.data
  return <section className="method-policy" aria-labelledby="method-policy-title">
    <div><p className="method-eyebrow">Фактическая конфигурация</p><h2 id="method-policy-title">Какие сроки защищает этот стенд</h2><p>Срок отсчитывается от durable приёма и относится к отправке в RPC. Включение и финальность измеряются отдельно.</p><Link href="/streams/policy">Открыть действующую политику <MethodArrow direction="right" /></Link></div>
    <div className="method-policy-data"><ErrorBox message={read.error} />{!p && !read.error && <Loading />}{read.error && <button onClick={read.refresh}>Повторить чтение политики</button>}{p && <><div className="method-policy-heading"><span className="method-chip">Версия {p.version}</span><span>{p.document.scheduler?.algorithm ?? 'FIFO с проверкой срока'}</span><button className="quiet" onClick={read.refreshMetadata}>Обновить</button></div><dl className="method-deadlines">{[['Срочные', p.document.urgentMs], ['Стандартные', p.document.standardMs], ['Массовые', p.document.bulkMs]].map(([label, ms]) => <div key={label}><dt>{label}</dt><dd>{Number(ms).toLocaleString('ru-RU')}<small>мс до отправки</small></dd></div>)}</dl>{p.activatedAt && <small>Активирована {date(p.activatedAt)}</small>}<SnapshotStatus lastSuccessAt={read.lastSuccessAt} stale={read.stale} /></>}</div>
  </section>
}
