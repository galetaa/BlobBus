# Операторский CLI BlobBus

Этот документ описывает реализованный `pnpm ops -- …`. Нормативные процедуры и условия завершения находятся в [RB-01–RB-14](../15_RUNBOOKS.md). CLI использует действующие BFF/API, очереди операций и текущую сессию; локальные backup/rebuild создают отдельные закрытые каталоги. Команда не превращает частичную диагностику в разрешение продолжить обработку.

## Подготовка сессии

Команды выполняются из корня собранного workspace. Укажите профиль и его конфигурацию через `--profile`/`--config` либо `BB_ENV`/`BB_CONFIG_FILE`. Вне `local-demo` требуется HTTPS origin. Origin, приложение и domain проверяются по профилю и текущему BFF deployment. Нужен существующий аккаунт; создание первого owner выполняется обычным первоначальным входом приложения.

Создайте принадлежащий оператору файл с правами `0600`:

```json
{
  "origin": "https://blobbus.example",
  "login": "operator",
  "password": "<пароль существующего аккаунта>"
}
```

```bash
export BB_ENV=prod-like
export BB_CONFIG_FILE='<profile.json>'
export BB_PUBLIC_ORIGIN='https://blobbus.example'
export BB_OPS_SESSION_FILE='<новый закрытый session.json>'
pnpm ops -- session login --credentials-file '<credentials.json>'
pnpm ops -- status --json
pnpm ops -- session logout
```

Login не перезаписывает существующий session file. Logout отзывает серверную сессию и удаляет её локальный файл. Смена роли/отзыв сессии учитываются следующим запросом; ранее сохранённый план не сохраняет прежние права. Server mutations требуют origin, текущий CSRF и стабильный idempotency key. Для `owner`/`operator` нужны соответствующие scopes приложения; назначение роли само по себе не заменяет проверку scope.

## План, применение и неизвестный результат

Для mutation сначала получите `--dry-run --reason '<incidentId>'`. Проверьте target, appId, предлагаемые параметры, revision и `blocker`. Для исполнения повторите параметры с `--apply --expected-revision '<revision>'`. Preview ничего не отправляет в signer и не меняет durable состояние сервиса. Сохранение локального immutable plan и read-only проверка backup могут создавать закрытые временные файлы.

По умолчанию удалённая операция ожидается до 310 секунд. `--no-wait` возвращает receipt сразу. `PENDING`/`RUNNING` и неизвестный HTTP-результат имеют exit code 7: повторяется та же команда с теми же actor/параметрами. Изменение reason, plan, revision или scope создаёт другую идентичность и не служит способом повторить неизвестную операцию. Каноническая сериализация делает порядок полей JSON несущественным для нового UUIDv8 ключа.

```bash
pnpm ops -- runtime pause --target both --dry-run --reason '<incidentId>'
pnpm ops -- runtime pause --target both --apply \
  --expected-revision '<revision из preview>' --reason '<incidentId>'
pnpm ops -- operation get --id '<operationId>' --json
```

Lookup поддерживает `delivery`, `runtime`, `attempt`, `retrieval`, `policy`, `scheduler`, `reader`, `replacement`. При необходимости передайте `--kind '<тип>'`. Возвращаемые actor/app/operation/URL bindings повторно проверяются SDK/CLI. Полный restore и независимый rebuild имеют локальные immutable receipts, описанные ниже.

| Код | Значение | Дальнейшее действие |
|---|---|---|
| 0 | Действие или заявленная проверка завершены | Читать точный `state` и scope результата |
| 2 | Неверные аргументы/профиль/обязательные флаги | Исправить команду до выполнения |
| 3 | Недостаточно прав, недействительная сессия/CSRF, небезопасный credential file | Исправить доступ и повторно проверить actor |
| 4 | Зависимость недоступна либо диагностика частична | Сохранить исходную команду и восстановить зависимость |
| 5 | Предусловие, revision, блокировка либо проверка полноты не выполнены | Устранить конкретный blocker; не объявлять успех |
| 6 | Нарушена целостность, scope или canonical/finalized evidence | Сохранить evidence и расследовать |
| 7 | Операция ещё выполняется или её исход неизвестен | Проверить receipt; не создавать другую операцию |

## Каталог команд

| Задача | Реализованная команда | Существенная граница |
|---|---|---|
| Состояние | `status --json` | Отдельные publisher/reader observations, `PARTIAL` при недоступном компоненте |
| Диагностика | `diagnostics export --incident … --redacted [--output …]` | Нет session/CSRF, endpoint secrets, payload, raw signed tx |
| Остановка/возобновление | `runtime pause/resume --target intake/dispatch/both` | Dry-run/apply/CAS; finality HALT не обходится |
| Attempt | `attempts inspect --id …`; `attempts reconcile --id …` | Reconcile существующих immutable hashes, без nonce reset |
| Nonce/fee replacement | `nonce inspect --publisher …`; `attempts replacement-plan/replace` | [Отдельный RB-02](NONCE_REPLACEMENT.md) |
| Источник цепи | `chain capabilities --verify`; `rpc diagnose --endpoint execution/beacon` | Закреплённый deployment, EL/CL; fixture не квалифицируется как сеть |
| Reorg | `chain reorg-inspect --from-block … [--to-block …]` | Не более 256 blocks, стабильный anchor, явный предел Reader observations |
| Finality incident | `chain finality-evidence --incident … --export [--output …]` | Read-only evidence; не снимает HALT |
| Lane | `lanes inspect --lane …` | Порядок, GAP, conflict, dirty projection и cursor различаются |
| Checkpoint | `checkpoints verify --lane … --checkpoint …` | Только указанный producer-signed finalized prefix |
| Conflict | `conflicts inspect --lane … --sequence …` | Сохраняются все доступные candidates; выбора победителя нет |
| Conflict export | `conflicts export --incident … --redacted [--output …]` | Owner; максимум 1000 результатов, `complete=false` при остатке |
| Publication/архив | `archive inspect --publication …`; `archive recover --publication … [--source …]` | Retry с expected retrieval generation, без изменения signed payload |
| Независимая перепроверка bytes | `archive verify-range --from-block … --to-block … [--archive …]` | Реальный отдельный Reader pipeline; максимум 10000 blocks |
| Пересканирование | `reader rescan`; `reader recover-gap --lane …` | Finalized range, lease/fencing, без переписывания ACK cursor |
| Перестройка | `reader rebuild-plan/rebuild`; `reader compare` | [Отдельный Reader runbook](READER_RECOVERY.md) |
| Storage | `storage diagnose --component publisher/reader/consumer`; `storage verify --component … --read-only` | Runtime DB credentials; durability/ledger/integrity, без DDL |
| Recovery readiness | `recovery preflight --json` | Отдельные configuration/storage/disk checks; частичный результат блокирует |
| Полная копия | `backup verify/restore`; `recovery verify --checkpoint-set …` | Новый STOPPED/DENY_ALL target, [полный backup](FULL_BACKUP.md) |
| Изменение policy | `config transition --plan '<policyVersion>'` | Только ранее VALIDATED версия, CAS draft revision и active baseVersion |
| Отзыв credential | `credentials revoke --key-id …` | Owner/API policy, CAS, idempotency; secret в response не возвращается |
| Identity transition | `identity transition-plan --manifest …`; `identity verify-transition --plan …` | Offline review, новый epoch/producer, старое evidence сохраняется |
| DLQ | `deliveries inspect/replay --subscription … --delivery …` | Expected replay generation, отсутствие skip, исходные bytes |

Мутации в таблице используют общий порядок preview/apply. `config transition` принимает номер существующей policy version; это не скрытый способ заменить application/domain manifest. `--output` создаёт новый файл с правами `0600` и не перезаписывает существующий. Полный diff индексов записывается JSONL, остальные exports — JSON.

## Отдельные DB credentials

Read-only storage/compare использует текущие runtime files установки. Явные overrides: `BB_READER_DB_URL_FILE`, `BB_PUBLISHER_DB_URL_FILE`, `BB_CONSUMER_SQLITE`. Нужны owner-only обычные файлы. PostgreSQL login не должен быть superuser, создателем БД/ролей, BYPASSRLS или членом `bb_migrator`; проверяется принадлежность runtime-группе. Для защищённых профилей требуется проверяемый TLS и `BB_STORAGE_TLS_CA_FILE`.

`recovery preflight` не запускает сервисы и не разрешает новые подписи. Успешная проверка SQLite integrity не означает сетевую финальность её событий. Read-only chain команды используют EL/CL URL files профиля, pin deployment, genesis, chainId, Registry bytecode hash и Electra response. Они не принимают произвольный `--rpc` для обхода pin.

## Identity transition — RB-10

```bash
pnpm ops -- identity transition-plan --manifest '<new-application.json>' \
  --schemas '<schema-directory>' --dry-run --reason '<incidentId>'
pnpm ops -- identity verify-transition --plan '<planId>' --json
```

Manifest должен сохранять app/domain, увеличивать `manifestVersion`, удалять старую lane и добавлять новую. Для того же producer/stream новая epoch строго больше прежней. Права неизменённых lane не расширяются внутри transition. План закрепляет точные новые bytes, schemas и исходный payer.

Готовность к offline review требует остановленных intake и dispatch, пустой admitted queue, отсутствия SIGNED/UNKNOWN и recoverable SUBMITTED attempts, runtime HALT и активных nonce families. Проверяются PREPARED, SUBMITTING, MINED/nonfinal семьи, усечение результата и обязательства того же EOA в другом контексте. Каждая retired lane должна иметь точный SATISFIED finalized checkpoint на текущей observed/finalized границе без conflict/dirty projection. Новые events после границы делают старый план непригодным.

`READY_FOR_OFFLINE_REVIEW` не включает новый signer, не переписывает историю, не переносит cursor и не заменяет manifest работающего процесса. Provision нового секрета, проверка адреса, установка manifest в новом stopped deployment, reconciliation старого sender и согласованный запуск остаются явными шагами RB-10. После компрометации ранее корректная подпись не доказывает отсутствие последствий компрометации.

## Проверки реализации

`pnpm test:ops:recovery` выполняет actual fresh-cluster restore/Reader/BFF упражнения. `pnpm --filter @blobbus/reader test:integration` дополнительно проверяет generation CAS и fenced rescan/GAP. `pnpm --filter @blobbus/ops test:unit` включает negative identity preconditions и отдельное криптографическое восстановление producer history. Полный policy browser проходит весь хвост restore/revocation, без subset mode.

Для сохраняемой описи кода, compiled runtime, точных команд и raw logs после полной сборки:

```bash
BB_CHROMIUM_PATH='<browser executable при явном выборе>' \
  python3 scripts/test/ops-qualification.py --transport tcp --output '<новый evidence-каталог>'
```

Тесты используют настоящие SQLite/PostgreSQL и явные детерминированные RPC fixtures. Они не подтверждают живую Ethereum-сеть, Docker, remote provider, эталонный RPO/RTO либо независимую подпись G8. Исторические сетевые доказательства сохраняются отдельно от нового native regression.
