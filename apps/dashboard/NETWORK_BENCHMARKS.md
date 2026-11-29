# Сетевой Benchmark Lab

Связанные требования: **REQ-UI-014, REQ-BENCH-003/004/005**, главы [11](../../docs/11_UI.md), [13](../../docs/13_BENCHMARKS.md) и [14](../../docs/14_DEVOPS.md). Исполнитель находится в `src/benchmark-network*.ts`; BFF routes — в `src/benchmark-network-routes.ts`.

## Что действительно исполняется

`LOCAL_EL_CL` и `TESTNET` отправляют заранее подписанные события через production `PublisherClient`. Publisher выполняет durable admission, собственный планировщик, nonce/fee reservation, подпись, публикацию и reconciliation. Dashboard не получает ключ плательщика, не вызывает `eth_sendRawTransaction` и не подменяет publisher симулятором. Независимый production reader проверяет события. Отдельный EL/CL источник проверяет deployment и receipts.

Сетевой capability поддерживает **`blobbus_v1`** с закреплённым digest активной production policy. Восемь исследовательских presets и matched comparison существуют в отдельном versioned simulation workflow. Сетевой запуск одной production policy не представляется сравнением восьми алгоритмов.

При отсутствии конфигурации оба сетевых источника имеют `DISABLED / NETWORK_NOT_CONFIGURED`. Конфигурация с `enabled: true` означает `CONFIGURED`: перед каждым новым запуском всё равно нужен успешный live preflight. Локальная симуляция, local CRUD и существующий publisher pipeline не зависят от этого дополнительного файла.

## Подготовка выделенного стенда

Используйте существующий квалифицированный deployment и действующие инструкции M0/эксплуатации. Текущий production chain adapter поддерживает **Electra / EIP-4844 v0**. Не называйте Fulu-провайдер совместимым: preflight отклоняет неподдержанный fork. Наличие historical M0 evidence не заменяет проверку текущего deployment.

Для каждой записи конфигурации нужны:

- Один закреплённый application manifest dashboard/publisher/reader, фактические chainId, Registry, deployment block/hash и bytecode hash; deployment manifest проверяется по SHA-256.
- Собственные EL и CL endpoints с согласованными блоками, genesis validators root и fork schedule. HTTPS обязателен для удалённых endpoints; HTTP разрешён только loopback. URL для RPC находятся в серверных файлах, в форме их задать нельзя.
- Отдельный payer для этого окружения. Не используйте его параллельно в другом sender/direct fallback/ручном кошельке. Config запрещает повтор одного payer в разных environments. Сканирование этого payer учитывает и reverted, и повторные оплаченные transactions; посторонние вызовы помечают run как contaminated.
- Publisher intake key с разрешениями на необходимые producer/epoch/serviceClass и `events:publish`/`events:read`; reader metadata key с `events:read`; отдельный server control secret для policy/runtime API.
- Пустая очередь и отсутствие reservation, signed/unknown attempts, pause/HALT и pending nonce перед Start. Подготовленный workload ещё не должен быть принят publisher или обнаружен reader.
- Работающие обычные publisher dispatch/reconciliation и reader scan/verification workers. Benchmark runner не запускает и не обходит эти службы.

Runtime-запросы policy/budget требуют существующую **текущую session**. Сетевой preflight/start/stop/resume в BFF разрешён owner/operator с `benchmarks:read`, `config:read`, `scheduler:operate` и доступом к app. Роль `benchmark_runner` имеет отдельные права симуляции; она не получает автоматически authority production publisher. Session не сохраняется в journal и не подменяется owner session.

## Жёсткий лимит расходов

Перед Start проверяется:

```text
deployment.totalBudgetWei − alreadyFinalizedWei <= requested budgetLimitWei
```

`reservedWei` **не вычитается** из этой верхней границы: ещё не завершённые попытки всё ещё могут потребовать оплаты. Перед новым run reservation должен быть нулевым. Проверяются также согласованность policy/deployment limits, remaining budget и отсутствие overcommit. Изменившийся sender/policy/nonce после dry-run делает Start недопустимым.

Таким образом пользовательский cap ограничивает действительно исполнимый deployment ceiling. Если у существующего publisher верхний лимит выше желаемого cap, настройте отдельный sender/deployment с подходящим пределом штатным deployment-процессом и выполните новый preflight. Уменьшение числа событий само по себе не ограничивает существующий payer.

Каждое событие проходит реальные `eth_estimateGas` для calldata/blob и проверки gas/fee/balance/budget. Сумма минимальных singleton upper bounds — консервативный preflight estimate, а не стоимость будущего адаптивного пакета. `upperEstimateWei`, `upperReservedWei`, provisional receipts и finalized receipts представлены раздельно.

Для включённого сетевого окружения требуются оба признака: серверный `allowSpend: true` и явный `selection.allowSpend: true`. Оба source не принимают chainId 1; название `LOCAL_EL_CL` не обходит mainnet guard. Source — обозначение закреплённого оператором стенда, а не автоматическое доказательство, что произвольная сеть является testnet. Сверяйте chain/genesis/deployment pins со своим утверждённым профилем.

## Конфигурация сервера

Dashboard читает один необязательный файл:

```sh
export BB_BENCHMARK_NETWORK_CONFIG_FILE=/srv/blobbus/benchmark/network.json
```

Ниже **валидная по схеме отключённая конфигурация**. Значения hash/address являются заполнителями формы, их нельзя использовать как квалифицированный deployment. Замените их digest фактических файлов, genesis validators root, digest активной policy, отдельным payer и commit сборки. Ключи здесь не указываются: только абсолютные FILE paths.

```json
{
  "version": 1,
  "environments": [
    {
      "id": "coursework-local",
      "label": "Учебный EL + CL",
      "source": "LOCAL_EL_CL",
      "enabled": false,
      "allowSpend": false,
      "publisherOrigin": "https://publisher.example.invalid",
      "readerOrigin": "https://reader.example.invalid",
      "publisherCredentialFile": "/srv/blobbus/secrets/benchmark-publisher.key",
      "readerCredentialFile": "/srv/blobbus/secrets/benchmark-reader.key",
      "publisherControlCredentialFile": "/srv/blobbus/secrets/publisher-control.key",
      "deploymentManifestFile": "/srv/blobbus/deployment/manifest.json",
      "deploymentManifestSha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "elUrlFile": "/srv/blobbus/secrets/el-url",
      "clUrlFile": "/srv/blobbus/secrets/cl-url",
      "rpcSourceId": "coursework-owned-el-cl",
      "consensusGenesisValidatorsRoot": "0x0000000000000000000000000000000000000000000000000000000000000000",
      "policyDigest": "0000000000000000000000000000000000000000000000000000000000000000",
      "payer": "0x2222222222222222222222222222222222222222",
      "maxBudgetWei": "1000000000000000",
      "releaseCommit": "0000000000000000000000000000000000000000",
      "dedicatedPayer": true,
      "pollIntervalMs": 5000,
      "drainTimeoutMs": 600000,
      "maxScanBlocks": 2048,
      "workloads": [
        {
          "id": "jobs-01",
          "label": "Подписанные задания: серия 01",
          "file": "/srv/blobbus/benchmark/workload-01.json",
          "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
        }
      ]
    }
  ]
}
```

Все пути абсолютные. Обеспечьте права чтения нужной service account; secrets и workload храните в закрытых каталогах. Dashboard journal находится в `benchmarkDirectory(manifestDigest)/network/network-benchmarks.sqlite`, directory mode 0700, DB mode 0600, WAL и synchronous FULL. Он хранит immutable signed envelopes для безопасного повтора, поэтому не входит в обычный публичный export.

## Подписанный workload без публикации

Не импортируйте `fixtures/`, test signers или qualification scripts в production entrypoints. Подготовьте новую отдельную producer SQLite DB и разрешённые application manifest lanes. Ниже команды существующего producer CLI: `append` создаёт durable event, `sign-pending` подписывает сохранённый digest. Они не выполняют dispatch.

Запускайте из корня репозитория. Пути и manifest hash относятся к вашему стенду:

```sh
export BB_NET_PRODUCER_DB=/srv/blobbus/benchmark/producer-01.sqlite
export BB_NET_APPLICATION=/srv/blobbus/deployment/application.json
export BB_NET_APPLICATION_SHA_FILE=/srv/blobbus/deployment/application.sha256
export BB_NET_SCHEMAS=/srv/blobbus/schemas
export BB_NET_WORKLOAD_OUT=/srv/blobbus/benchmark/workload-01.json

node apps/demo-producer/dist/cli.js migrate --db "$BB_NET_PRODUCER_DB"

node apps/demo-producer/dist/cli.js append \
  --db "$BB_NET_PRODUCER_DB" \
  --manifest "$BB_NET_APPLICATION" \
  --sha256 "$(cat "$BB_NET_APPLICATION_SHA_FILE")" \
  --schemas "$BB_NET_SCHEMAS" --pending-limit 256 \
  --command /srv/blobbus/benchmark/job-created-command.json

node apps/demo-producer/dist/cli.js sign-pending \
  --db "$BB_NET_PRODUCER_DB" \
  --manifest "$BB_NET_APPLICATION" \
  --sha256 "$(cat "$BB_NET_APPLICATION_SHA_FILE")" \
  --schemas "$BB_NET_SCHEMAS" --pending-limit 256 \
  --key-file /srv/blobbus/secrets/benchmark-producer.key
```

`job-created-command.json` использует действующую command schema demo-producer и producer, уже разрешённого manifest. Для нескольких producers повторите sign-pending с соответствующими отдельными ключами. Payer и producer signer различны. Не запускайте dispatch-worker на этой подготовительной БД: публикацией выбранного snapshot управляет network runner.

Следующая команда **только читает** подготовленную SQLite DB и экспортирует envelopes через существующий `ProducerStore.signedEnvelope`. Она не генерирует новые подписи и не отправляет HTTP/RPC. Сохраняет формат `network-workload-v1` с 1–256 событиями, последовательным расписанием в миллисекундах и seed как строкой:

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { ProducerStore, verifyProducer, readApplication } from './apps/demo-producer/dist/index.js'

const env = process.env
const manifest = readApplication(
  env.BB_NET_APPLICATION,
  readFileSync(env.BB_NET_APPLICATION_SHA_FILE, 'utf8').trim(),
  env.BB_NET_SCHEMAS,
)
const db = new DatabaseSync(env.BB_NET_PRODUCER_DB, { readOnly: true })
try {
  verifyProducer(db)
  const store = new ProducerStore(db, manifest, {
    pendingSignatureLimit: 256,
    requestedUnitsLimit: 1000000000n,
  })
  const rows = db.prepare(`
    SELECT '0x'||lower(hex(event_id)) AS id FROM outbox
    WHERE state='READY_TO_SEND'
    ORDER BY created_at_ms,lane_id,sequence_sort LIMIT 257
  `).all()
  if (!rows.length || rows.length > 256) throw new Error('Expected 1–256 signed events')
  const workload = {
    version: 'network-workload-v1',
    seed: '1',
    durationMs: Math.max(10000, rows.length * 1000 + 1000),
    warmupMs: 0,
    events: rows.map((row, index) => ({
      offerAtMs: index * 1000,
      envelope: store.signedEnvelope(row.id),
    })),
  }
  writeFileSync(env.BB_NET_WORKLOAD_OUT, JSON.stringify(workload, null, 2) + '\n', {
    flag: 'wx', mode: 0o600,
  })
} finally {
  db.close()
}
JS

sha256sum "$BB_NET_WORKLOAD_OUT"
sha256sum /srv/blobbus/deployment/manifest.json
git rev-parse HEAD
```

Внесите фактические SHA-256/commit в конфигурацию. Workload должен содержать непрерывные цепочки от sequence 1, previousEventId 0; последующие записи ссылаются на предыдущий signed eventId. Preflight проверяет подпись, domain, manifest authorization, schema, порядок, уникальность и отсутствие этих событий в сети. Seed — метаданные подготовленного input, runner не заново генерирует события по seed.

Повтор того же Start idempotency key возвращает исходный run. Повтор исследования требует нового подписанного workload и нового разрешённого stream/manifest либо отдельного окружения; ранее остановленный snapshot тоже нельзя незаметно переиспользовать как новый run. Для незавершённого run используется Resume, который сохраняет его идентичность.

Stop и Resume также сохраняют durable command receipt, привязанный к actor, action, run и idempotency key, **до** пробуждения worker. Повтор того же запроса после потерянного ответа возвращает текущее состояние без нового окна reconciliation и без нового snapshot. Тот же key с другим run отклоняется `409 / IDEMPOTENCY_KEY_REUSED`. Если процесс завершился между записью команды и запуском worker, повтор исходного key показывает `needsResume`; новое явно выполненное действие Resume с новым key запускает оставшуюся работу. Возобновление сохраняет действующие запреты Stop и истёкшего admission window.

## Работа из интерфейса и интерпретация

Выберите Source, доступный config/workload, budget и явное разрешение расходов. Dry-run не публикует. Его результат действует 60 секунд и привязан к selection, config, workload, policy, nonce и текущей авторизации. Start заново проверяет sender и отсутствие принятых inputs, затем сохраняет run и immutable envelopes **до** первого внешнего вызова.

Preflight и повторная проверка Start имеют общий предел времени **90 секунд на команду**, включая цикл проверки всех event IDs. По истечении времени preflight возвращает `startAllowed: false / NETWORK_PREFLIGHT_TIMEOUT`, а Start — `503 / NETWORK_START_TIMEOUT` без запоздалой автоматической отправки. Если граница времени пересечена во время durable commit, сохранённая команда остаётся доступна по исходному idempotency key и требует Resume; результат после deadline не разрешает автоматическую публикацию. Клиент ждёт эти две команды до 100 секунд; обычные запросы не получают такого увеличения timeout. Каждый отдельный transport request дополнительно ограничен существующим десятисекундным timeout SDK/source.

В unknown admission сохраняется исходный eventId/envelope. Повтор отправляет ровно те же bytes, а production admission исключает второе логическое событие. Stop прекращает новые admissions, сохраняет неопределённый результат уже начатых запросов и продолжает observation. После перезапуска dashboard session отсутствует: `needsResume` требует текущую авторизованную session. Если окно генерации завершено или Stop уже принят, Resume выполняет reconciliation без возобновления генерации.

Stop прерывает текущий scan и начинает ограниченный `drainTimeoutMs` период сверки. Закрытие runner прерывает ожидание network operations и оставляет durable состояние для Resume. Signal проверяется между блоками, транзакциями, событиями и RPC; уже начатый read-only запрос SDK, который не поддерживает signal напрямую, завершается по своему transport timeout, но не задерживает caller и не начинает следующую операцию. После исчерпания observation deadline результат остаётся `UNRESOLVED / NETWORK_OBSERVATION_TIMEOUT`; фактическая отправка не объявляется отменённой по одному лишь прерыванию ожидания.

Результат содержит source `OBSERVED_NETWORK`, точные wei из canonical receipts, provisional/finalized/orphaned состояния, paid reverted tx, planned/offered/accepted/rejected/unknown/censored counts, verified availability/finality и safe event metadata. Source среды остаётся `LOCAL_EL_CL` либо `TESTNET`; среда EL+CL обозначена `DEVNET`. `applied: null` означает, что применение бизнес-проекции consumer **не наблюдалось**. Этот runner не вычисляет fairness, end-to-end consumer latency или статистический выигрыш восьми policies из одного запуска.

При отсутствии finality/receipt/source или после истечения observation window результат остаётся `UNRESOLVED`. Завершение lifecycle не означает полное исследование. Receipt actual fee вычисляется как `gasUsed × effectiveGasPrice + blobGasUsed × blobGasPrice`; оплаченные reverted и duplicate calls включаются в сумму. Сумма finalized сверяется с изменением sender ledger. Расход относится ко **всем** транзакциям выделенного payer в окне. Точный состав каждого Registry call не сверяется с workload; дополнительные события того же payer в том же Registry не обнаруживаются как посторонний target. Поэтому при таком трафике точную атрибуцию стоимости выбранному workload утверждать нельзя. Reorg сохраняет ORPHANED evidence и исключает его из canonical expense.

Export JSON содержит текущий safe result и историю завершённых snapshots. Reconciliation создаёт новый result digest, прежний snapshot сохраняется. `resultSha256` вычислен по сохранённому view с `resultSha256: null` и `needsResume: false`; `needsResume` в текущем HTTP read — динамическое состояние worker. HTTP `Content-Digest` дополнительно хеширует точные bytes скачанного JSON. Credentials, session, payload и signatures в этих views отсутствуют.

## Проверка без расходов

```sh
pnpm --filter @blobbus/dashboard exec tsc -p tsconfig.json
node --test apps/dashboard/test/benchmark-network.test.mjs
```

Тесты используют временную реальную SQLite DB, контролируемый adapter и loopback HTTP fixtures production SDK/EL/CL форматов. Они проверяют отказ при cap ниже enforceable ceiling, reservations, idempotency, restart/unknown, Stop, provisional/finalized reconciliation, domain/genesis/fork pins, запрет chainId 1 для обоих source, paid reverted receipts, deadlines и cancellation без запоздалого запуска. Эти тесты **не являются** фактическим сетевым benchmark и не закрывают live qualification. Сам код не включает production конфигурацию, встроенный private key или заранее объявленный PASS live-публикации.
