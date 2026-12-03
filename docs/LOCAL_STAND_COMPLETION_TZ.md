# Техническое задание на завершение и приёмку BlobBus на локальном стенде

**Версия документа:** 1.1, 3 декабря 2026 года. Редакция под 150 GB данных и 50 GB окружения.

**Обязательное ограничение владельца:** вся работа выполняется на локальной машине в пределах `150000000000` bytes для исследования, evidence и его рабочих операций плюс `50000000000` bytes для окружения. Здесь 1 GB = 1 000 000 000 bytes. Резервы, временные файлы, replay, упаковка, контейнеры, БД и сохранённые промежуточные результаты входят в эти пределы. Дополнительное многотерабайтное хранилище не является условием основного процесса.

**Полный процесс:** начать с подготовленной ОС и исходников, выполнить все обязательные этапы, безопасно остановиться, выключить машину, продолжить с сохранённого состояния и получить полный проверяемый результат. Нормативный контракт ограниченного хранилища и продолжения находится в разделе 24; он применяется ко всем разделам 4–23.

**Статус этой редакции:** ТЗ на обязательную доработку и последующую квалификацию. В текущем runtime нет полного режима `LOCAL_150GB`, нового компактного evidence store и общего возобновляемого контроллера. Эти возможности нельзя считать уже реализованными по наличию документа. Существующие команды и предлагаемые интерфейсы ниже явно различаются.

**Объект:** окончательный программный выпуск BlobBus R1 со всеми обязательными P0/P1.

**Обязательный вход:** `RELEASE_COMMIT`, полный 40-символьный Git hash интегрированной и проверенной версии. Он заполняется после объединения исправлений.

**Результат:** воспроизводимые стендовые проверки, исправленные выявленные дефекты, комплект технических evidence и решение по G0–G8/A1–A14. Отчёт курсовой и презентация в этот документ не входят.

Проверенная основа production runtime: `6860a92a04df66e1f6fd2d84a07254e29566ffbf`. Окончательный `RELEASE_COMMIT` включает последующие документацию/evidence. Состав runtime фиксируется в `infra/evidence/r1-completion-2026-12-03/runtime-source-manifest.json`; совпадение проверяется, а не предполагается по сообщению о «документальном» commit.

Документ является самостоятельным планом выполнения оставшихся работ. Он дополняет [приёмку](16_ACCEPTANCE.md), [DevOps](14_DEVOPS.md), [runbooks](15_RUNBOOKS.md), [тестовую стратегию](12_TEST_STRATEGY.md), [APP/CLOUD](24_LOCAL_CRUD_AND_CLOUD.md) и [traceability](21_TRACEABILITY.md), сохраняя исходные критерии. Машинный рабочий список: [LOCAL_STAND_CHECKLIST.json](LOCAL_STAND_CHECKLIST.json). Профиль лимитов: [LOCAL_STAND_PROFILE_150GB.json](LOCAL_STAND_PROFILE_150GB.json). Порядок первого запуска и остановки: [LOCAL_STAND_START_150GB.md](LOCAL_STAND_START_150GB.md).

## 1. Объём и границы

Выполнить инженерную приёмку конкретного release: установка, protocol/contract, API/storage, реальная сеть, интерфейс/авторизация, cloud persistence, сбои/архив/DR, performance, research и передача. Все требования P0 и P1 обязательны для R1. Технические APP/CLOUD требования адаптации также обязательны; они не становятся P2 при отключении cloud в локальной конфигурации.

P2, включая BAM wire adapter, BLS/ZK, on-chain consumer, participant payments, online rotation и дополнительные сети, не реализуются скрыто в рамках этой приёмки. Новая сеть/fork требует своей явной квалификации. Смена credential SQL не является online rotation producer identity.

Часть оставшихся работ представляет собой запуск уже реализованных механизмов на реальных ресурсах. Для A7 отсутствует готовый driver создания конкурирующей ветви в живой EL/CL сети; его разработка и квалификация задана отдельно в разделе 11. Управляемые RPC regressions уже существуют, но не закрывают эту живую проверку. Дополнительно обязательны bounded storage, независимое потоковое восстановление, контроль квот и durable pause/resume по разделу 24. Они расширяют BB-063/068/069, не меняя число экспериментов, BB-1 wire bytes или научную методику.

Изменения production-кода, зависимостей, images, migration SQL, analysis или конфигурации после фиксации `RELEASE_COMMIT` образуют новую версию кандидата. Повторять затронутые проверки и сохранять прежние результаты. Старые pinned исследовательские кампании новым анализом не продолжать; после исправлений нужен новый runtime snapshot и plan pin.

Отдельное исключение касается только физического представления уже неизменяемых результатов: qualified storage-only repack по §24.12 получает новый migration/codec manifest и сохраняет исходные scientific pins и каждый byte stream. Он не разрешает незаметно обновить scheduler, generator, analysis или продолжать старый engine новым runtime.

## 2. Правила исполнения и статусов

1. Выполнять этапы последовательно по зависимостям. Независимые unit/static проверки допускается распараллелить. Performance, resource-sensitive research и процессы, использующие одну DB/nonce family, запускаются изолированно.
2. Использовать отдельные test identities, каталоги и volumes. Не применять операции удаления к действующей пользовательской установке. Перед restore/promotion обязателен verified backup и явно названный target.
3. Сохранять точную команду, release/config hash, начало/конец, exit code, raw assertions и путь evidence. Проверяющий должен иметь доступ к материалам соответствующего scope.
4. `PASS` означает исполнение всех assertions данного шага на зафиксированных входах. `FAIL` означает наблюдаемое нарушение. `BLOCKED` означает конкретно отсутствующий ресурс/доступ/предусловие. `NOT_RUN` означает, что выполнение не начиналось. Неполные результаты не превращаются в PASS.
5. Ошибка сети после mutation означает неизвестный исход до чтения receipt/reconciliation. Повторяется исходная команда с тем же key/body/revision; новая изменённая команда не служит повтором UNKNOWN.
6. Повтор после исправления создаёт новый именованный run. Предыдущий FAIL/BLOCKED сохраняется. Финальные отрицательные исследовательские результаты не являются дефектами, если методика исполнена корректно.
7. Перед выполнением сетевой отправки установить допустимый scope и server-side budget выбранного disposable deployment. Реальный funded testnet и платные ресурсы требуют существующих полномочий владельца на этот deployment/лимит. Подготовка конфигурации и read-only preflight продолжаются независимо от наличия funding.

Операторский CLI обычно использует коды 0/2/3/4/5/6/7: завершение, аргументы, права, зависимость, предусловие, верификация, pending/unknown. У `release:verify` собственная шкала: `INTEGRITY_VERIFIED`/`REVIEW_VERIFIED`, `BLOCKED` exit 6, `FAIL` exit 7, `INVALID` exit 1. У campaign preflight `BLOCKED_RESOURCE` имеет exit 2. Всегда читать точный JSON state, а не только общий код.

Файл `LOCAL_STAND_CHECKLIST.json` содержит 43 задачи с зависимостями, входами, действиями, критериями и ожидаемыми artifacts. LS-01–36 сохраняют прежние ID; LS-37–43 задают новый storage/resume контракт. Перед работой создать отдельную копию для своего `RELEASE_COMMIT`/`RUN_LABEL`, заполнить owners и inputs. Все исходные статусы `NOT_RUN`; это шаблон, а не свидетельство проведённой приёмки. Каждая запись `executions` заполняется фактическими command/timestamps/exitCode/pins/assertions, а `artifactRecords` содержит path/SHA-256/scope. При BLOCKED обязательны конкретный `blocker`, owner и `nextAction`. JSON не является shell script, команды из него не запускаются автоматически. Новые команды имеют `implementationRequired: true`, пока соответствующая capability не реализована и не квалифицирована. Семейства REQ в задачах служат навигацией; финальный dossier требует покрытия каждого обязательного REQ отдельно.

## 3. Матрица итоговой приёмки

| Gate | Вход | Результат и условие PASS | Этапы этого ТЗ |
|---|---|---|---|
| G0 | Чистый release, frozen specification, ресурсы | Toolchain/config/domain/schema/image pins, qualified capability profile, нет неизвестных P0 предпосылок | 4–7, 10, 13 |
| G1 | Собранный protocol/Registry | Vectors, negative/boundary tests, exact deployed bytecode/ABI/schema; checkpoint ABI входит уже в P0 | 6, 9–10 |
| G2 | Настоящие PostgreSQL/SQLite/API | Durable admission/outbox/inbox, conflict/races/idempotency, роль и scope, crash consistency | 8–10, 12 |
| G3 | Квалифицированные EL/CL/Registry | BLOB и CALLDATA, independent retrieval, finalized application, UNKNOWN и canonicality | 10–12, 17–18 |
| G4 | Работающий BFF/UI, test accounts | Journeys, bootstrap, auth/RBAC/TLS/CSRF, error/conflict/unavailable, отсутствие S0/S1 и утечки | 7–9, 13–14 |
| G5 | Finalized fixtures, archives и backup | Fault matrix, A7/A8/A9, independent rebuild до checkpoint, измеренные crash/backup RPO/RTO | 11–12, 14 |
| G6 | Reference host | Нормативные admission/scheduler измерения и остальные NFR сценарии | 15 |
| G7 | Frozen research runtime и ресурсы | Полная матрица B0–B7/training/held-out/ablations/faults, live/testnet/calibration, честный анализ и независимый повтор | 16–20 |
| G8 | Кандидат и доказательства G0–G7 | Чистая установка из bundle, SBOM/licenses/checksums, upgrade/rollback/restore, signed review и ownership | 21–23 |

При невозможности закрыть отдельный gate остальные доступные работы продолжаются. Интегратор не подписывает полный R1 ACCEPT при открытом обязательном gate или S0/S1. Положительные historical evidence применимы только при явном доказательстве неизменности относящегося runtime/config и согласии reviewer; они не называются новым запуском.

## 4. Входные параметры и каталог evidence

Ответственный заполняет installation record до первого запуска:

| Параметр | Требование |
|---|---|
| `RELEASE_COMMIT` | Полный hash финального commit; checkout чистый, родители и объект Git доступны verifier |
| `RUN_LABEL` | Уникальное безопасное имя серии, например `r1-20261203-01`; повтор получает новый label |
| `BB_CONFIG_FILE`, `PROFILE`, `BB_ENV` | Абсолютный файл профиля и согласованное имя; `PROFILE` для Make, `BB_ENV` либо `--profile` для ops; значения должны обозначать одну установку |
| `BB_INFRA_STATE_DIR` | Закрытый каталог данной установки, отличный от используемого стенда пользователя |
| `EVIDENCE_ROOT` | Новый каталог вне checkout; публичные очищенные данные отделены от private artifacts |
| `STUDY_ROOT` | Полное research/evidence хранилище с hard cap 150000000000 bytes; все active/replay/staging/pause данные находятся внутри его квоты |
| `ENV_ROOT` | Выделенное окружение с hard cap 50000000000 bytes; toolchain, Docker/Kurtosis, БД, WAL, snapshots, caches и временные файлы по §24.2 |
| `STAND_PROFILE_FILE` | Проверенный профиль LOCAL_150GB; фактические абсолютные пути, квоты и список всех owned storage targets |
| `BB_PUBLIC_ORIGIN` | Точный HTTPS origin целевого приложения; loopback exception только для разрешённого local-demo |
| Deployment | chainId, genesis, fork, Registry address/codehash/deployment block, application/schema digests |
| Secrets | Пути owner-only файлов, владельцы и способ восстановления; значения в record не записывать |
| Payer/budget | Отдельный sender/fallback payer, nonce, enforceable total budget и fee/gas caps; integer decimal wei |
| Reviewer/owner | Реальные ответственные и область независимости проверки; не подставлять вымышленные реквизиты |

Пример расположения: `ENV_ROOT=/srv/blobbus-runtime`, `STUDY_ROOT=/srv/blobbus-study`; внутри первого `releases/<commit>`, `private/<run>`, `infra/`, `cache/`, внутри второго `<run>/control`, `objects`, `active`, `replay`, `staging`, `reports`. `EVIDENCE_ROOT` указывает внутрь `STUDY_ROOT`. Конкретные пути выбирает оператор при init; вся прежняя `/srv/blobbus/...` раскладка в примерах подразделов отображается на эти учтённые roots. Это обозначения путей, а не автоматически созданная установка. Работа вне двух учтённых областей запрещена для данного профиля; существующая пользовательская установка не переносится и не очищается автоматически.

В evidence хранить `run-index.json` или эквивалентный реестр: task ID, REQ/T/A/G IDs, command, status, exitCode, timestamps, commit, config/build/runtime pins, artifacts с SHA-256, ограничения. Дополнительно сохранить defect register с severity/owner/disposition. Raw credentials, setup code, cookie, CSRF, payer keys, secret URL и raw signed transaction запрещены в публичном пакете.

Private DB/nonce journals и recovery bundles сохраняются закрыто, пока нужны для UNKNOWN/restore. Публичный evidence экспорт строится по allowlist файлов и полей, затем проходит secret scan. Публикация всего `BB_DEVNET_DIR` запрещена: он содержит credentials и sender state. Поиск слов `password`/`key` не заменяет проверку содержимого и происхождения файлов.

## 5. Ресурсы и программные зависимости

| Компонент | Закрепление и подготовка |
|---|---|
| ОС/CPU | Основная квалифицированная native среда Linux x86_64; отличающаяся архитектура требует отдельной проверки c-kzg/Foundry/runtime |
| Node/pnpm | `22.21.1` / `10.18.3`, `.node-version`, `packageManager`, оба frozen lockfile |
| TypeScript | `5.9.3` из repository lockfile |
| Foundry/solc | Forge `1.7.1`, solc `0.8.30`, EVM Prague, optimizer 200; `contracts/package.json`, `foundry.toml` |
| Crypto | viem `2.58.8`, c-kzg `4.1.0`, exact trusted setup checksum, OpenZeppelin `5.4.0` |
| PostgreSQL | Server/client utilities major 17 для native backup/rebuild; целевой image проверяется по exact digest и schema compatibility |
| Native tools | Python 3.11+, C/C++ toolchain, make, Git, OpenSSL, jq, curl, util-linux `findmnt`/`lsblk`, strace для WAL fault; Go для pinned MinIO build и обязательно для текущего `compare-archive.mjs capture`, который читает build metadata готового binary |
| Browser | Chromium соответствующей Playwright `1.58.2`; точный browser version в evidence |
| Private network | Docker Engine/Compose с записанными версиями; Kurtosis `1.23.0`, ethereum-package `5.0.1`; exact EL/CL/genesis image digests из `infra/m0/devnet.yaml` |
| Security | Trivy `0.76.2` по `scripts/security/trivy.lock.json`; свежая DB не старше 48 h; source и все pinned images |
| G6 | 4 vCPU, 8 GiB, SSD и наблюдаемый cgroup v2; подробности раздела 15 |
| G7 simulation и все evidence | Локальный hard cap 150 GB, последовательная обработка, полный компактный архив и потоковый replay; обязательная реализация и квалификация §§16,24 |
| Сопутствующее окружение | Локальный hard cap 50 GB, включая data roots контейнеров, native БД/WAL, toolchain, snapshots и caches; учёт и квалификация §24 |
| A7/W7 | Дополнительные изолированные EL/CL/validator nodes, управляемое сетевое разделение, pinned reorg driver; размер уточняется по topology plan, G6 с этим не совмещать |

Исторические pinned images не считаются безопасными только потому, что когда-то прошли M0. Точные final digests должны пройти раздел 13, после их изменения повторяется compatibility/roundtrip/restore. Docker-ресурсы и native PostgreSQL работают с настоящей durability; для performance/DR запрещено заменять постоянный диск tmpfs. Connection pools bounded: исходный общий бюджет приложений 40, publisher/reader до 10 каждый, control 5, cloud runtime/provision по 5; фактический суммарный бюджет всех replicas фиксируется.

## 6. Входной G0 checklist и базовая сборка

Это последовательность существующих команд, отдельного `gate0` subcommand в проекте нет.

1. Создать чистый checkout/изолированный worktree `RELEASE_COMMIT`; проверить `git rev-parse HEAD`, отсутствие tracked diff и ожидаемый remote/source. Не менять текущую рабочую копию пользователя наугад.
2. Установить два lockfile и native зависимости. Подготовить solc/Foundry, KZG setup, PostgreSQL и Chromium. Проверить права каталогов, свободные порты/диск и доступ к требуемым registries.
3. Выполнить команды из корня checkout:

```bash
pnpm install --frozen-lockfile
pnpm --dir infra/m0 install --frozen-lockfile
pnpm --filter @blobbus/contracts build
pnpm --filter @blobbus/dashboard exec playwright-core install chromium
pnpm --silent run doctor -- --profile local-demo --json
pnpm --silent config:validate -- --profile local-demo --json
pnpm lint
pnpm typecheck
pnpm build
pnpm docs:check
sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS
pnpm test:contracts
pnpm protocol:vectors
```

`pnpm run doctor` проверяет pinned versions, архитектуру, native KZG proof, SQLite, Docker/Compose, диск и loopback bind. Слово `run` обязательно: у pnpm 10.18.3 есть одноимённая встроенная команда, которая не запускает проверку BlobBus. Для целевого live профиля выполнить `pnpm --silent run doctor -- --profile local-full --config "$BB_CONFIG_FILE" --json` и аналогичный `config:validate` после подготовки deployment. `fixture` не даёт допуска к сетевой qualification.

**PASS:** все обязательные checks выполнены, hashes совпадают, runtime exports/native code работают, exact source/build/component inventory сохранён. **FAIL:** несовпадение signed/schema/build/invariant. **BLOCKED:** недоступный registry, Docker, browser/native dependencies либо неподдерживаемая архитектура; записать именно отсутствующий компонент и продолжить независимые проверки. Не использовать `--ignore-scripts` как окончательную замену native c-kzg build.

## 7. Подготовка профилей, миграций и первоначального входа

### 7.1. Режимы Make и сохранность данных

| Команда/условие | Реальное поведение |
|---|---|
| `make start` в Git `main`, без явного CONFIG/альтернативного state dir | Пересоздаёт встроенный disposable `local-demo`: прежние accounts/drafts/volumes заменяются, создаются учебные данные |
| `make resume` в этом режиме | Пересобирает/поднимает с сохранёнными данными; использовать для повторной работы и демонстрации |
| `make stop` | Останавливает приложения/хранилища встроенного стенда, данные сохраняет |
| `make down` встроенного main demo | Удаляет его volumes/state; это отдельная destructive операция |
| `make start PROFILE=local-full CONFIG=/absolute/profile.json` | Обычный foreground lifecycle явного профиля |
| Явный CONFIG/альтернативный `BB_INFRA_STATE_DIR`, распакованный архив без `.git` | Обычный lifecycle; `infra:down` сохраняет named volumes |

Для приёмки использовать явную собственную конфигурацию и отдельный `BB_INFRA_STATE_DIR`; штатный встроенный demo пригоден для отдельного disposable bootstrap test. Не запускать `make start` на main как способ «просто перезапустить» сохранённые данные. После каждой команды проверить output origin/profile/state directory.

```bash
export BB_INFRA_STATE_DIR=/srv/blobbus/private/stand-r1-01
export BB_CONFIG_FILE=/srv/blobbus/private/stand-r1-01/profile.json
export BB_PUBLIC_ORIGIN=https://blobbus.example
pnpm infra:up -- --profile local-full --config "$BB_CONFIG_FILE" --json
pnpm db:migrate -- --profile local-full --config "$BB_CONFIG_FILE" --json
pnpm config:validate -- --profile local-full --config "$BB_CONFIG_FILE" --json
make start PROFILE=local-full CONFIG="$BB_CONFIG_FILE"
```

До первого `make start` заменить пример `BB_PUBLIC_ORIGIN` фактическим HTTPS origin из installation record, подготовить TLS reverse proxy, certificate chain/CA и маршрутизацию к BFF. Make не создаёт публичный origin и сертификат автоматически. Без явного HTTPS origin launcher выбирает loopback HTTP, который профиль `local-full` отклоняет с `HTTPS_OR_EXPLICIT_LOOPBACK_HTTP_REQUIRED`. Проверить доверие браузера к CA и точное соответствие Origin/Host до bootstrap.

Сначала подготовить application/schema/admission/deployment и пути secrets по [профилям](../infra/profiles/README.md). Live profile требует реальный `local-electra` (для testnet `testnet-electra`), exact deployment SHA и отдельные endpoint files. Не исправлять ошибку live-конфигурации переключением на fixture с прежней маркировкой evidence.

### 7.2. Базы и секреты

Local Compose создаёт ограниченные SQL logins и отдельный migration credential; `db:migrate` сверяет append-only ledgers в control/publisher/reader и применяет additive SQL под lock. Для отдельно подготовленной DB администратор применяет `infra/postgres/bootstrap.sql` и создаёт login в `bb_migrator`; deployment command получает его через `BB_MIGRATION_DB_URL_FILE`, при частном CA через `BB_MIGRATION_TLS_CA_FILE`. Runtime migration credentials не получает.

Для штатного старта live workers необходимы distinct producer signer и publisher payer, `producerDelivery`/`publisherSender`/consumer sections с pinned manifests, exact original nonce/budget и fee file hash. Повторный запуск сохраняет nonce/ledger и проверяет исходные параметры. Отсутствие worker секции не объявлять полным pipeline. Secret files принадлежат service owner, `0600`; private parents `0700`. Effective config показывает hashes/наличие, не содержимое секретов.

**PASS:** migrations на пустой DB и предыдущем поддерживаемом ledger выполнены без удаления данных; повтор идемпотентен; неверный checksum/future schema блокирует startup; runtime roles не имеют DDL/owner/BYPASSRLS. Сохранить before/after ledgers, роли, sanitized startup и readiness observations.

### 7.3. Первый owner и аккаунтный сценарий A1/A13

На отдельной пустой установке после READY:

```bash
make setup-code PROFILE=local-full CONFIG="$BB_CONFIG_FILE"
```

Полученный `setupCode` вводится только в форме первичной настройки; он не попадает в screenshots/public logs. Задать логин, имя и пароль не короче 12 символов, подтвердить пароль. Publish grant по умолчанию выключен и включается отдельным явным действием. После создания выполнить обычный login.

Проверить race двух клиентов bootstrap: создаётся один owner; второй клиент не может использовать прежнюю форму/setup key для нового владельца. Потеря ответа разрешается входом с заданными данными, а не повторным созданием аккаунта. Owner создаёт отдельные viewer/operator/benchmark_runner, задаёт app scopes; новый пользователь входит, меняет пароль, заполняет профиль и выходит. Password/role/account revoke аннулирует прежние sessions. Local account и remote membership являются двумя commits; failed provisioning виден отдельно.

Текущие regression команды:

```bash
pnpm --filter @blobbus/dashboard test:setup
pnpm --filter @blobbus/dashboard test:setup-browser
```

**PASS:** UI выполняет полный путь, sessions/CSRF/Origin/RBAC реально проверяются сервером, первоначальный bootstrap закрыт после owner. Серверные secrets и чужие credentials не попадают в browser storage, URL или DOM; введённые password/setup code очищаются после завершения формы, разрешённый однократный показ собственного API key не сохраняет его незапрошенно. Browser fixture не заменяет A1 чистую установку другим исполнителем.

## 8. Прикладная система, общий workspace и пользовательские сценарии

### 8.1. A11/A12: local CRUD, immutable publication и races

Через Jobs создать отдельный DRAFT, перечитать после refresh, изменить с expected revision, перечитать и физически удалить. Перезапустить сервисы с сохранением state и подтвердить отсутствие записи. Второй draft опубликовать через BFF; записать eventId, sequence, receipt и signed snapshot. Повтор той же команды не создаёт второе событие. Update/Delete опубликованного snapshot запрещены.

Параллельно выполнить publish/edit/delete одной revision: ровно один согласованный исход, без частичного outbox/receipt и без исчезновения уже опубликованной истории. Проверить ownership, body limits, предел 10000 строк `state=DRAFT` на приложение, stale snapshot/CAS и readable errors с сохранением unsaved input. Отдельно проверить лимит очереди `PENDING_SIGNATURE` outbox из конфигурации launcher (`--pending-limit`, штатно 64); это другой ресурс, не предел CRUD draft. SQL/read-only inventory подтверждает local persistence, но не заменяет UI путь.

```bash
pnpm test:app
pnpm test:demo
```

`demo:run --scenario outbox` имеет scope `LOCAL_DURABLE_PUBLICATION`; наличие локального outbox не считается chain inclusion/application. Для фактического live пути используется отдельный `happy-path` после сетевой qualification:

```bash
pnpm demo:run -- --profile local-full --config "$BB_CONFIG_FILE" \
  --scenario happy-path --timeout-seconds 1800
```

Нужен `BB_OPS_SESSION_FILE` действующего scoped оператора. PASS live demo требует того же eventId у независимого consumer, `APPLIED`, local business state и ACK. Timeout остаётся неуспехом ожидания, финальность не ускоряется искусственно.

Перед `demo:run` и всеми последующими `pnpm ops -- ...` подготовить операторскую оболочку. `PROFILE=...` относится к Make и не выбирает профиль ops. Использовать текущую установку и новый owner-only session file:

```bash
export BB_ENV=local-full
export BB_CONFIG_FILE=/srv/blobbus/private/stand-r1-01/profile.json
export BB_PUBLIC_ORIGIN=https://blobbus.example
export BB_OPS_SESSION_FILE=/private/operator/session-r1-01.json
pnpm ops -- session login --credentials-file /private/operator/credentials.json
pnpm ops -- status --json
```

`credentials.json` имеет ровно `origin`, `login`, `password` действующего оператора; origin совпадает с pinned `BB_PUBLIC_ORIGIN`, file 0600, parent 0700. Пароль не вводится аргументом команды. Пример hostname заменить настоящим HTTPS origin стенда. Session file не должен существовать до login. У оператора должны быть текущие grants на приложение/операции; роль сама по себе их не заменяет. После упражнений выполнить `pnpm ops -- session logout`. Файл `BB_OPS_SESSION_FILE` является JSON `{origin,session}` и не подходит вместо raw cloud owner token files из §8.2.

### 8.2. TLS и собственная shared PostgreSQL

Managed provider опционален. Допустима PostgreSQL на том же сервере, что BFF, с доступом второго физического клиента к приложению. Не требуются третий узел, обязательный Supabase или платный hosting. Обязательны реальная серверная persistence, логическое разделение stores, TLS/RLS/CAS и клиентское наблюдение нового release. Ранее подтверждённая владельцем топология остаётся `USER_CONFIRMED`; её не переименовывать в новый инструментальный запуск.

Для R1 cloud qualification подготовить HTTPS origin приложения и CA/hostname-verified SQL. Tailscale HTTP удобен для разрешённого demo, но сам по себе не подтверждает HTTPS UI/TLS DB. Публиковать наружу только gateway; SQL, internal APIs и metrics не открывать без отдельного защищённого канала.

Администратор применяет `infra/postgres/cloud-roles.sql` и создаёт отдельные logins в `bb_cloud_migrator`, `bb_cloud_provision`, `bb_cloud_app`. `bb_cloud` исключить из публичных exposed schemas провайдера. Настроить server-only файлы:

- `CLOUD_DATABASE_URL_FILE`, `CLOUD_PROVISION_DATABASE_URL_FILE`, отдельный deployment-only `CLOUD_MIGRATION_DATABASE_URL_FILE`;
- `CLOUD_TLS_CA_FILE`, стабильный `CLOUD_INSTALLATION_ID`, `CLOUD_ENABLED=true`;
- `CLOUD_MODERATION_WORKSPACES_FILE` с разрешёнными owner-workspace UUID;
- для bootstrap/reconcile действующей owner session: `CLOUD_OWNER_SESSION_FILE`, `CLOUD_OWNER_CSRF_FILE`, `CLOUD_WORKSPACE_COMMAND_FILE`, текущий control digest key.

PostgreSQL URI имеет username/password/hostname/database, без query/hash options; они не должны переопределять TLS/search_path/transport. Runtime pool max 5, connect/query/statement timeout 5000 ms. Мигратор max 1 и не монтируется в runtime. Для IPv6 literal проверять IP SAN; DNS соединение сохраняет SNI.

`cloud:provision` и `cloud:reconcile` запускают BFF CLI напрямую. Они не читают `BB_CONFIG_FILE`/`PROFILE` и не наследуют автоматически environment уже работающего launcher. В их операторской оболочке дополнительно задать пути **той же установки**: `BB_CONTROL_DB_URL_FILE`, `BB_SESSION_KEY_FILE`, `BB_CONTROL_DIGEST_KEY_FILE`, `BB_APP_MANIFEST_FILE`, его доверенный `BB_APP_MANIFEST_SHA256` и `BB_SCHEMA_DIR`. Эти значения берутся из подготовленных private installation files, не из вывода process environment. Пустая/чужая session или digest/application identity должна блокировать команду. Cloud migration выполняется отдельной оболочкой с migration credential; этот credential не передаётся runtime BFF.

После заполнения installation record пример привязки существующих файлов выглядит так (пути manifest/schema/CA/workspace заменить фактическими; файл trusted hash создаётся при проверке профиля):

```bash
export BB_INSTALLATION_DIR="$BB_INFRA_STATE_DIR/local-full"
export BB_CONTROL_DB_URL_FILE="$BB_INSTALLATION_DIR/credentials/control.url"
export BB_SESSION_KEY_FILE="$BB_INSTALLATION_DIR/apps/session.key"
export BB_CONTROL_DIGEST_KEY_FILE="$BB_INSTALLATION_DIR/apps/control-digest.key"
export BB_APP_MANIFEST_FILE=/private/config/application.json
export BB_APP_MANIFEST_SHA256='<доверенный SHA-256 application из профиля>'
export BB_SCHEMA_DIR=/srv/blobbus-release/packages/config/schemas
export CLOUD_ENABLED=true
export CLOUD_INSTALLATION_ID='<UUID этой установки>'
export CLOUD_DATABASE_URL_FILE=/private/cloud/runtime.url
export CLOUD_PROVISION_DATABASE_URL_FILE=/private/cloud/provision.url
export CLOUD_TLS_CA_FILE=/private/cloud/ca.pem
export CLOUD_MODERATION_WORKSPACES_FILE=/private/cloud/moderation-workspaces.json
export CLOUD_OWNER_SESSION_FILE=/private/cloud/owner-session-token
export CLOUD_OWNER_CSRF_FILE=/private/cloud/owner-csrf-token
export CLOUD_WORKSPACE_COMMAND_FILE=/private/cloud/workspace-command.json
```

Owner session/CSRF файлы содержат действующие значения соответствующей owner session, а не JSON `BB_OPS_SESSION_FILE`; их нельзя подменять друг другом. Создавать/хранить их owner-only и не печатать. Migration command использует `CLOUD_MIGRATION_DATABASE_URL_FILE` плюс тот же проверенный `CLOUD_TLS_CA_FILE` в отдельном deployment context.

```bash
pnpm db:migrate:cloud
pnpm cloud:provision
```

`CLOUD_WORKSPACE_COMMAND_FILE` для provision содержит `workspaceId`, `name`, `idempotencyKey` UUID. Повтор сохраняет receipt. Все local/cloud миграции довести до текущей версии release; исторические номера 011/004 являются минимальными основаниями прежних функций, а не указанием остановить актуальные миграции.

Если endpoint/CA/server roles не предоставлены, отмечается `BLOCKED` именно целевая cloud qualification. Unit/TLS loopback tests продолжаются; offline mode не закрывает A13/A14.

### 8.3. A13/A14: account, profile, shared data и отказ

| Подсценарий | Действия | Обязательный результат |
|---|---|---|
| Shared persistence | Owner grants membership; пользователь сохраняет profile/WORKSPACE view/note; второй разрешённый клиент выполняет fresh read | Те же id/value/revision из DB после новой session; при здоровой сети видимость ≤10 s при poll/refresh |
| CAS | Два клиента читают одну revision, первый сохраняет, второй отправляет старую | 409 без silent overwrite; dirty input сохранён, повтор новой версии только явный |
| Неизвестный ответ | Proxy теряет ответ или возвращает JSON 500/502/504 после действительного commit | UI повторяет exact key/body, одна mutation/revision/event; до reconciliation новая изменённая команда блокируется |
| Policy recovery | Потерять ответ activation, перезагрузить страницу; запретить storage read или повредить command record; изменить command bytes между чтением и подтверждением reset | Fail-closed, история проверяется; явный reset локальной повреждённой записи не изображается отменой операции сервера; устаревшее подтверждение не удаляет изменившийся command record |
| Role/RLS | Два workspace/app, PRIVATE views, payload scopes, revoke membership/app, direct-ID/replay | Текущая авторизация применяется повторно; foreign resource 404/deny без leak; app owner не обходит RLS |
| SQL least privilege | Runtime пробует DDL/TRUNCATE/SET ROLE в provision/migration и membership write | Отказ; чередование actors на одном соединении не оставляет context |
| TLS negative | Wrong CA, wrong hostname, DSN downgrade; IPv6 при выбранном размещении | Соединение блокируется, secret value не появляется в error/log |
| Cloud outage | Отключить только cloud DB; выполнить local login/Jobs и разрешённое событие основного pipeline | Нет ложного save; unsaved fields сохранены; основной поток не зависит от cloud; actual pipeline продолжение подтверждено receipt, а не только login |
| Membership repair | Сорвать remote grant после local commit; повторить; disable/re-enable; reconcile | Local account один; old epoch не даёт доступ; explicit новый grant не удаляется старым cleanup |
| Quotas | Конкурентные writes на 100 views/user/workspace, 10000 notes/workspace, 30 cloud writes/minute | Ограничения атомарны, hidden RLS rows учитываются, bounded failures |
| UI | 360/390/1366/1920 CSS px, zoom 200%, keyboard, refresh/back/forward | Jobs/Events/Streams/policy/workspace/profile/accounts/research доступны, нет перекрытых действий, смысл не только цветом |

Для reconciliation command file содержит единственное `workspaceId`:

```bash
pnpm cloud:reconcile
pnpm test:cloud
pnpm test:e2e
```

Сценарии `test:cloud`/`test:e2e` используют временные локальные DB/сессии. Целевой remote deployment и реальные клиенты проверяются отдельно по таблице. В evidence фиксировать server-side revision/commit, наблюдения клиента, время, TLS fingerprints, roles/migrations и request/operation IDs без секретов.

## 9. Регрессионный контур перед live qualification

| Команда | Что проверяет | Чего сама не доказывает |
|---|---|---|
| `pnpm test:unit` | Unit/property/config/SDK/analysis assertions всех packages | Реальную сеть, browser layout, целевой cloud/DR |
| `pnpm test:contracts`, `pnpm protocol:vectors` | Foundry/ABI/hash/signature/codec совместимость | Реально deployed bytecode текущего Registry |
| `pnpm test:integration` | Настоящие локальные stores/API, auth/races/durability | Производительность reference host и live EL/CL |
| `pnpm test:archive`, `pnpm test:backup:archive` | S3/KZG/conditional writes/export на локальных отдельных MinIO | Физическую независимость пользовательской backup площадки |
| `pnpm test:fault` | Fault boundaries с настоящими stores и controlled RPC; WAL error через strace | Живую competing branch A7 |
| `pnpm test:restart:reader`, `pnpm test:restart:consumer` | Restart/crash/ACK/cursor regressions | Фактический RTO целевого deployment |
| `pnpm test:replacement` | Nonce/replacement/auth/ledger regressions | Принятие bump действующим EL txpool |
| `pnpm test:ops:recovery` | Legacy restore, requested prefix, independent rebuild, operations, release transition | Полный production-site DR |
| `pnpm test:backup:postgres`, `pnpm test:backup:sqlite`, `pnpm test:backup:cloud`, `pnpm test:backup:full`, `pnpm test:backup:prefix` | Реальные локальные snapshots, encrypted bundle, restore и consistency | Измеренный RPO/RTO именно выбранной пользовательской установки |
| `pnpm test:security` | Контракт security tooling | Свежий scan final images |

Нативные tests требуют PostgreSQL 17 tools, допустимого локального socket/loopback transport и ptrace/strace для WAL injection. Если Unix sockets недоступны, поддерживаемый harness включает `BB_TEST_PG_TRANSPORT=tcp`; native restore использует `BB_PG_RESTORE_TRANSPORT=tcp` и SCRAM. Нельзя включать trust в удалённом HBA либо отключать fsync для прохождения. Некоторые исторические qualification scripts в разделе 10 требуют Linux Unix sockets и объявляют это отдельным предусловием.

Добавленные в текущем коде проверки identity Reader metadata, exact retry после 5xx, fail-closed policy command storage, IPv6 TLS и метрик должны входить в новые release tests. В регрессионной части проверить HEAD как read с ростом соответствующего `*_read`, сохранение исходного HTTP error при бросающем/переполненном metrics registry и отсутствие новых callbacks после detach всех pool observers. Эти instrumented Node/TLS integration assertions не требуют отдельного физического размещения, но их результаты связываются с release. Для Reader metadata несовпадение EIP-712 eventId/derived lane приводит к безопасному `READER_EVENT_MISMATCH`; согласованные forensic UNVERIFIED/INVALID/CONFLICT карточки остаются доступны. Ни metadata card, ни UI success не подменяют проверку подписи/финальности consumer.

## 10. Реальные BLOB/CALLDATA и приёмочный fixture

### 10.1. M0 и полный пользовательский путь

```bash
bash infra/m0/run.sh
pnpm test:dev:electra
pnpm test:dr:electra
```

Каждый wrapper создаёт свой одноразовый private enclave. Первый проверяет type 2 и type 3, EL receipt/block binding, full 131072-byte blob через CL, KZG/commitment/versioned hash. Он не является A2 consumer acceptance. Второй разворачивает Registry и проходит браузерный JobDraft→publisher→reader→consumer/ACK с естественной finality. Третий выполняет stale sender recovery на живой private Electra.

**PASS:** chain/genesis/fork/code/domain совпадают с pins; реальные типы transaction соответствуют заявленному transport; до finality нет consumer effect, после один commit и ACK того же eventId; paid ledger сходится с receipt. Unsupported fork/retrieval, optimistic CL, неизвестный setup или blob fallback вместо BLOB являются блокировкой соответствующего claim.

### 10.2. Долго живущая свежая сеть для A2/A3/A8

Скрипт `run.sh` останавливает свой enclave при выходе, поэтому для последующих ручных qualification шагов нужна отдельная управляемая сеть. Следующая последовательность соответствует существующему contract harness:

```bash
export BB_DEVNET_DIR="$(node infra/m0/prepare-devnet.mts --second-publisher)"
bb_stand_enclave="$(basename "$BB_DEVNET_DIR" | tr '[:upper:]' '[:lower:]')"
kurtosis run --enclave "$bb_stand_enclave" \
  --args-file "$BB_DEVNET_DIR/config.yaml" \
  github.com/ethpandaops/ethereum-package@5.0.1 >/dev/null 2>&1
export M0_EL="http://127.0.0.1:$(kurtosis port print --format number "$bb_stand_enclave" el-1-geth-lighthouse rpc)"
export M0_CL="http://127.0.0.1:$(kurtosis port print --format number "$bb_stand_enclave" cl-1-lighthouse-geth http)"
export BB_GENESIS_HASH="$(curl -fsS -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["0x0",false]}' \
  "$M0_EL" | jq -er '.result.hash')"
```

Дождаться первого CL head с `version=electra`, `execution_optimistic=false`, положительным execution payload block number. Ограничить ожидание по примеру `infra/m0/run.sh`; timeout сохраняется, с пустым head не продолжать. Не сохранять raw upstream genesis diagnostics в public log.

```bash
node contracts/scripts/deploy.mts >"$BB_DEVNET_DIR/manifest.tmp"
mv "$BB_DEVNET_DIR/manifest.tmp" "$BB_DEVNET_DIR/manifest.json"
node contracts/scripts/verify.mts "$BB_DEVNET_DIR/manifest.json"
```

Команды выполняются последовательно с остановкой при ошибке; `manifest.tmp` публикуется только после успешного deploy. Deployment имеет отдельный durable sender journal и bounded test budget. Retry сохраняет каталог/genesis и исходные signed bytes. После capture остановить только собственный enclave: `kurtosis enclave stop "$bb_stand_enclave"`.

### 10.3. A2: 60 событий и независимое восстановление

```bash
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
cp "$BB_DEVNET_DIR/consumer-a2.json" "$BB_DEVNET_DIR/consumer-a2-first.json"
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node apps/reader/test/compare-a2.mjs \
  "$BB_DEVNET_DIR/publisher-a2.json" \
  "$BB_DEVNET_DIR/consumer-a2-first.json" "$BB_DEVNET_DIR/consumer-a2.json"
```

Базовый fixture: 3 producer × 2 lanes × 10 events, 60 eventId. Ожидание: 60 inbox/localCommitId, 6 cursors sequence 10, 18 COMPLETED jobs, 6 CREATED, 18 consumed units. Эталон identity/business digest берётся из `fixtures/gpu-acceptance/expected.json`; не заменять эталон заново вычисленным результатом ради PASS.

Каждый consumer запуск использует свежие reader PostgreSQL и consumer SQLite, не имеет publisher DB credentials и не читает publisher state. Потеря ACK response не меняет localCommitId. Сохранить actual receipts/proofs, два rebuilt indexes/business digests, grants и allowlisted network/process dependency audit.

### 10.4. A3 и разрешённый direct fallback

A3 выполняется на другой свежей сети; `qualify-a3.sh` сам хранит одну consumer SQLite для обеих фаз:

```bash
BB_QUALIFY_SCENARIO=A2 bash apps/publisher/test/qualify-dispatch.sh
bash apps/publisher/test/qualify-a3.sh
node apps/reader/test/compare-a3.mjs capture "$BB_DEVNET_DIR" "$BB_DEVNET_DIR/a3-report.json"
node apps/reader/test/compare-a3.mjs verify "$BB_DEVNET_DIR/a3-report.json"
```

PASS: 60 тех же signed events через BLOB и CALLDATA, 120 finalized occurrences, 60 logical events и неизменных localCommitId; без второго бизнес-эффекта. Оба реальных сетевых расхода учтены.

DIRECT, отдельная свежая сеть:

```bash
BB_QUALIFY_SCENARIO=DIRECT bash apps/publisher/test/qualify-dispatch.sh
BB_QUALIFY_SCENARIO=DIRECT bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node apps/reader/test/compare-direct.mjs capture "$BB_DEVNET_DIR/direct-proof.json"
node apps/reader/test/compare-direct.mjs verify "$BB_DEVNET_DIR/direct-proof.json"
```

PASS: отдельный durable fallback sender сохраняет eventId/payload/signature, автоматический fallback по умолчанию выключен, explicit paid duplicate policy и budgets соблюдены. Поздняя публикация основного publisher даёт occurrence/expense, но не второй effect. UNKNOWN admission не подменяется утверждением «publisher точно не принял».

### 10.5. A4/A5: gap и equivocation

На выделенных test lanes воспроизвести seq1→seq3 при отсутствующей seq2 и две разные подлинные версии одной позиции. Не использовать conflict fixture из этой проверки для happy path. Producer key/signature относятся к разрешённым fixture identities; invalid signature не считается equivocation.

Проверить publisher gap rejection 409 отдельно от reader, который может обнаружить seq3 раньше seq2 в опубликованной истории. Consumer cursor остаётся на 1, потом проходит до 3 только после обычных checks seq2. Для conflict сохраняются обе версии и evidence, lane останавливается; второй effect отсутствует. Если первая версия уже применена, UI показывает disputed applied state честно.

Локальные asserts входят в `test:fault`/reader projection/consumer tests. Живой сценарий исполнять через реальные Registry publications и reader/consumer, с independent read-back каждого occurrence. Если для выбранной topology не подготовлен соответствующий signed fixture driver, задача остаётся NOT_RUN/BLOCKED; не придумывать несуществующие `BB_QUALIFY_SCENARIO=A4/A5`. Подготовить отдельный stand driver на production SDK и зафиксированных fixtures с теми же входами/outputs/receipt checks; он не должен писать прямо в runtime таблицы для имитации публикации.

## 11. Разработка и квалификация живого reorg orchestrator для A7/W7

### 11.1. Требуемый результат и текущий пробел

Нужен воспроизводимый driver реальной конкурирующей ветви на pinned private EL/CL, вызываемый research fault controller и отдельным A7 сценарием. В текущем репозитории есть scanner/projection/restart regressions с controlled RPC и интерфейс внешней reorg-команды в `benchmark-network-faults.ts`. Готовой реализации изменения fork choice живого devnet не найдено. `pnpm test:fault`, synthetic RPC response и успешный exit внешнего процесса не являются live reorg evidence.

Работа выполняется в новом коде стенда, например `infra/reorg/`, с README, versioned schema/config, source/build hashes, unit negative tests и live qualification report. Имя каталога является предлагаемым результатом разработки, а не существующей командой запуска.

### 11.2. Input contract и изоляция

До первого запуска зафиксировать immutable plan: version, runId, scope `LOCAL_DISPOSABLE_RESEARCH`, `isolated=true`, `disposable=true`, chainId, EL genesis, CL genesis validators root, active fork, all client images/runtime hashes, Registry/application hash, topology/validator allocation, endpoint secret file hashes, target depth, schedule, timeout, allowed local resources и output parent.

Topology включает минимум два независимых EL+CL участника и достаточные валидаторы/контроль proposer/attestation для двух настоящих нефинальных branches с общим предком. Один стандартный M0 EL+CL/validator client такую проверку сам по себе не обеспечивает. Validator keys распределить без одновременного дублирования активного signing key; сохранить slashing-protection state. Способ разделения сети, выбора ветви и восстановления связности описать заранее. Не использовать публичную сеть, production keys или переиспользованный рабочий sender context.

Plan допускает только заранее подготовленные local endpoint files и ресурсы данного run. Любой network/genesis/fork/hash mismatch, unknown target, существующий чужой output, изменённый binary/config или небезопасный file path приводит к отказу до mutation. Адреса и credentials из произвольного browser request не принимаются. Все API calls/процессы bounded по времени, размеру и retries; команды запускаются через argv без shell.

### 11.3. Совместимость с существующим W7 controller

В `bb1-local-network-faults-v1` уже предусмотрены `reorg.executable`, `executableSha256`, массив `args`, `timeoutMs`. Текущий controller разрешает по умолчанию 60000 ms и максимум 90000 ms. Он передаёт:

```text
BB_RESEARCH_CHAIN_ID
BB_RESEARCH_REORG_DEPTH=1
BB_RESEARCH_REORG_HEAD
BB_RESEARCH_REORG_HEAD_NUMBER
BB_RESEARCH_FINALIZED_HASH
BB_RESEARCH_SCOPE
```

Driver должен проверять эти условия и привязывать их к pinned plan, не принимать env как неограниченное разрешение управлять сетью. Подготовка topology/branches выполняется до scheduled mutation, чтобы изменение на 960 s укладывалось в контракт timeout. Выход 0 означает лишь завершение driver, подтверждение reorg остаётся обязанностью независимого observer.

В сценарии W7 нужен depth 1: прежний нефинальный head заменён блоком на той же высоте, общий parent сохранён, прежний finalized block не изменён. Более глубокая случайная reorg не квалифицируется как требуемый W7 depth-1 случай. A7 может иметь отдельный заранее declared depth/config; его результаты не смешиваются с W7.

### 11.4. Алгоритм сценария и crash lifecycle

1. Проверить готовность всех nodes, совпадение genesis/fork и общий canonical/finalized anchor. Сохранить начальные block/slot/root, peers и служебный read-only snapshot.
2. На короткое, заранее заданное окно управляемо разделить необходимые связи или withholding blocks так, чтобы реальные validators произвели branch A и branch B с общим родителем. Конкретный механизм должен быть проверен на выбранных clients; подмена block JSON/receipt не допускается.
3. Через штатный sender включить исходное подписанное событие в A. Дождаться `INCLUDED`, подтвердить отсутствие FINALIZED/business effect и сохранить сырые блок/receipt/CL root.
4. Управлением связностью/attestation/fork choice добиться выбора B наблюдаемыми EL+CL. Не пытаться переписать уже finalized checkpoint; окно ограничить до финализации A.
5. Observer независимо читает обе ветви, старый/новый canonical head, общий parent и сохранный finalized. Затем production scanner/retrieval/projection обрабатывает reorg штатным путём.
6. При необходимости повторно включить те же signed bytes в B и дождаться естественной finality. Проверить canonical receipts/nonce ledger/reservations и один consumer effect.
7. Восстановить связность только собственных ресурсов, сохранить immutable результат и состояние driver. Crash/timeout сохраняет `INCOMPLETE` и сведения фактической фазы, а не запускает неизвестную mutation заново. Resume выполняет read-only reconciliation перед следующим действием; новый runId не выдаётся за продолжение старого.

Стадии driver: prepared, partitioned, branch-observed, switch-requested, switched, connectivity-restored, verified либо failed/incomplete. Это предлагаемая внутренняя модель нового стендового инструмента, не новые production event states. Каждая mutation записывает journal до/после; повтор одной фазы идемпотентен либо явно требует ручного осмотра. SIGTERM восстанавливает только принадлежащую run связность, не удаляет журналы и не убивает посторонние nodes.

### 11.5. Acceptance и evidence

**PASS A7:** occurrence A сохранено как orphaned; cursor scanner возвращён к общему предку без пропущенного диапазона; event content не удалено; orphan не даёт irreversible consumer effect; canonical finalized occurrence B применено ровно один раз; exact cost/nonce receipts согласованы с canonical chain. Evidence включает обе реальные EL block headers/bodies, соответствующие CL roots/slots, receipt/log/tx bindings, topology/image/config hashes, команды с timestamps, journal driver, network observation timeline, reader state transitions и consumer inbox/business/cursor/ACK.

**PASS W7:** дополнительно точный scheduled clock/runId, depth 1, фактическое изменение на 960 s согласно исходному плану, неизменный parent/finalized, подтверждение controller в `fault-evidence.sqlite`. `TEST_CLOCK`, missed schedule или неподтверждённое воздействие не дают qualified fault.

**Отдельный finalized contradiction:** внедрить противоречивый trusted-source response в честно обозначенной negative fixture, проверить durable HALT, safe diagnostics и запрет опасных writes/apply. Не изображать реальное нарушение consensus safety для этого случая. После HALT нет автоматического выбора победителя либо снятия блокировки по одному успешному RPC.

**FAIL:** изменился finalized block, событие применено до finality/дважды, потерян orphan evidence, пропущен range, unsafe nonce reuse, mismatch pins. **BLOCKED:** недоступная topology/client capability, недостаток ресурсов или невозможность deterministic branch control. **INCOMPLETE:** interrupted mutation с сохранённым journal; gate остаётся открытым. Результат driver не редактируется вручную в PASS.

## 12. Fault matrix, архив, независимое восстановление и DR

### 12.1. A6, restart/UNKNOWN и replacement

Пройти границы before/after outbox commit, admission commit/HTTP reply, signed durable write/RPC, RPC accepted/lost response, receipt persist, reader cursor, consumer commit/ACK и archive upload/manifest. Для каждой сохранить вход, injected failure, persisted state, restart и повтор той же identity.

```bash
pnpm test:fault
pnpm test:restart:reader
pnpm test:restart:consumer
pnpm test:replacement
pnpm test:dr:electra
```

Локальные wrapper tests отделены от live network trials. На disposable private EL/CL дополнительно получить реальную pending transaction, через оператора подготовить replacement и применить его:

```bash
pnpm ops -- attempts replacement-plan --id '<attemptId>' --dry-run --reason '<incidentId>'
pnpm ops -- attempts replacement-apply --plan '<planId>' --apply \
  --expected-revision '<sourceAttemptRevision>' --reason '<incidentId>'
pnpm ops -- operation get --id '<operationId>' --json
```

План существующего CLI сохраняет quote/head/ledger/policy pins и истекает; те же plan/revision/reason нужны для retry. Проверить принятие fee bump действующим txpool и конечный canonical receipt одного hash family. Payload/blob/nonce/to/value/gasLimit immutable; только согласованные fee fields изменяются, delta reservation не списывается повторно. Наблюдаемые настроенные Geth txpool/blobpool parameters входят в evidence.

Crash RTO: measured time от остановки до ready и безопасного продолжения ≤60 s при исправных DB/RPC. Readiness не появляется до reconciliation. Lost ACK не повторяет local effect; внешняя HTTP effect exactly-once допустима только при действительном downstream idempotency contract. UNKNOWN consumed nonce без установленной payload identity оставляет HALT/unresolved, а не выдуманную финальность события.

### 12.2. A8/A9 и signed checkpoint prefixes

На свежей сети с подготовленным MinIO/bucket и подтверждённым retention:

```bash
BB_QUALIFY_SCENARIO=CHECKPOINTS bash apps/publisher/test/qualify-dispatch.sh
BB_QUALIFY_SCENARIO=CHECKPOINTS bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node packages/archive/test/with-minio.mjs bash apps/publisher/test/qualify-archive.sh
node apps/reader/test/compare-archive.mjs capture "$BB_DEVNET_DIR/checkpoint-proof.json"
node apps/reader/test/compare-archive.mjs verify "$BB_DEVNET_DIR/checkpoint-proof.json"
```

`BB_MINIO_BIN` указывает на проверенный локальный binary; recipe pinned build и archive config есть в [packages/archive](../packages/archive/README.md). Установленный Go нужен и при готовом binary: `compare-archive.mjs capture` вызывает `go version -m` и проверяет pinned module/build metadata. Текущий capture не принимает container-only MinIO вместо этого binary. Для нового container провести тот же protocol/retention test на exact image digest отдельным квалифицированным capture/provenance, не выдавая штатную binary-команду за выполненную container-проверку.

Сначала сделать publisher DB недоступной и начать с пустых reader/consumer. Отключить network body и оба archive paths: получить `UNAVAILABLE`, точный GAP, checkpoints `FINALIZED_UNRESOLVED`, без применения пропуска. Повреждённая копия отклоняется как CORRUPT. Вернуть исправную независимую копию: KZG/versioned hash/receipt/domain/bytes связаны, восстановлены исходные 60 identities/6 cursors/business digest и шесть SATISFIED checkpoints sequence 10. Completeness ограничена этим signed prefix.

Проверить обе archive queues publisher/reader: read-back перед AVAILABLE, durable job/retry/lease, failure после upload, conditional PUT, corrupted manifest/blob, primary outage, вторичный источник. Source order и sourceId сохранены; совпадение bytes само по себе не повышает finality. Raw blobs имеют минимум 90 суток retention, protected recovery/research ranges под explicit hold. Удаление выполняется только отдельным согласованным inventory/operation; в R1 нет автоматической очистки подписанной истории.

### 12.3. Backup и restore local installation

Установить 12-hour backup schedule операционным средством стенда, хранить независимую копию recovery bundle текущей установки и проверять возраст действительно восстановимого cutoff. Создание задания cron само по себе не подтверждает RPO. Не переносить cloud store в состав local bundle без отдельной проверки. Backup source, отдельная неизменяемая copy и restore target входят в учтённый peak 50 GB (§24.2); подтверждённые research originals входят в 150 GB. Этот пункт не требует каждые 12 часов дублировать все логические raw bytes исследовательской кампании. Независимая recovery copy по REQ-OPS-018 и настоящее восстановление остаются обязательными; один каталог на одном диске не объявляется защитой от полной физической потери этого диска.

Перед `backup:full create` явно настроить source SQL environment: эта команда не извлекает PostgreSQL credentials из profile или state автоматически. Нужны `PGHOST` (абсолютный Unix socket directory либо `127.0.0.1`), `PGDATABASE`, `PGUSER` с правом `SET ROLE bb_migrator`; для TCP также `PGPORT` и owner-only `PGPASSFILE` с SCRAM password. Для штатного Compose имена обычно `blobbus` и `bb_install_migrator`, но использовать фактически созданный login/DB. `--source` содержит существующие `producer.sqlite` и `consumer.sqlite`, output parent заранее создан с 0700, recovery key с 0600. Пример для подготовленного local TCP источника:

```bash
export PGHOST=127.0.0.1
export PGPORT='<фактический порт локального PostgreSQL>'
export PGDATABASE=blobbus
export PGUSER=bb_install_migrator
export PGPASSFILE=/private/backup/source.pgpass
export TMPDIR=/private/backup/tmp
```

Для Unix source задать фактический socket path. Source database environment нужен create; verify/restore используют изолированный проверочный кластер и не требуют исходных SQL credentials. Ни backup key, ни пароль не передаются строкой CLI.

```bash
pnpm backup:full -- create --config "$BB_CONFIG_FILE" \
  --source /private/installation/apps --output /private/backups --key-file /private/backup.key
pnpm backup:full -- verify --bundle /private/backups/full-UUID \
  --sha256 '<trusted-manifest-sha256>' --key-file /private/backup.key
pnpm backup:full -- restore --bundle /private/backups/full-UUID \
  --sha256 '<trusted-manifest-sha256>' --key-file /private/backup.key \
  --output /private/recovered/new-installation
```

`--output` full restore является точным новым target, существующий не перезаписывается. Bundle шифрует PG/SQLite/raw blobs; private keys и credential values восстанавливаются отдельно. Нужен запас пространства: четырёхкратный размер local relations/SQLite, raw unique protected blobs и 256 MiB reserve, текущий cap 100000 blobs. Сохранить cutoff, source high-water marks, inventory, independent trusted hash и verified restore timing.

После restore PostgreSQL остановлен и deny-all; не запускать sender автоматически. Сохранить sealed copy, создать рабочую копию, provision новые scoped runtime credentials, применить требуемые additive migrations, reconcile все known hashes/nonce families с сетью, проверить consumer business/inbox/cursor/ACK. Readiness/resume только после проверки. Цель DR RPO ≤24 h, RTO ≤4 h; crash RPO=0 относится к committed local DB и не заявляет устойчивость к потере диска.

### 12.4. Проверка содержания восстановленного prefix

Создать owner-only checkpoint set `blobbus-recovery-checkpoint-set-v1`: applicationSha256, список laneId/checkpointId и все subscriptions восстановленного consumer. Затем:

```bash
pnpm ops -- backup restore --bundle '<bundle>' --sha256 '<trusted-hash>' \
  --key-file '<recovery-key-file>' --target '<new-target>' --dry-run --reason '<incidentId>'
pnpm ops -- backup restore --bundle '<bundle>' --sha256 '<trusted-hash>' \
  --key-file '<recovery-key-file>' --target '<same-target>' --apply \
  --expected-revision '<trusted-hash>' --reason '<incidentId>'
pnpm ops -- recovery verify --target '<same-target>' --checkpoint-set '<checkpoints.json>' --json
```

Проверить restored `reader-evidence.jsonl`, подписанные checkpoints, event lists и фактическую consumer projection; checksum bundle недостаточно. Пропущенная subscription/requested checkpoint блокирует completeness.

Для независимого rebuild без publisher DB:

```bash
pnpm ops -- reader rebuild-plan --target '<new-reader-target>' \
  --to-finalized '<canonical-finalized-block-hash>' --archive '<restored-raw-archive>' \
  --checkpoint-set '<checkpoints.json>' --dry-run
pnpm ops -- reader rebuild --plan '<planId>' --apply \
  --expected-revision '<same-planId>' --reason '<incidentId>'
pnpm ops -- reader compare --left current --right '<new-reader-target>' \
  --output '<new-complete-diff.jsonl>' --json
```

Native helper имеет только reader schema и credentials, no signer/publisher DB. Пустой checkpoint set даёт только canonical range scope, не signed prefix completeness. Preserve INCOMPLETE/FAILED namespaces и original receipts. После rebuild переключение service отдельно; оно не является побочным эффектом compare. Перед activation проверить redelivery на прежнем consumer inbox.

### 12.5. Отдельная cloud recovery и credentials

`CLOUD_PG_HOST` для текущего native backup helper задаётся DNS-именем либо IPv4: его parser не принимает literal IPv6, хотя runtime `cloudPool` поддерживает IPv6. Для IPv6-размещения использовать DNS с соответствующим AAAA и корректным TLS SAN, не отключая hostname verification. `CLOUD_BACKUP_LOGIN` имеет право `SET ROLE bb_cloud_migrator`; password находится только в owner-only `CLOUD_BACKUP_PASSFILE`. Это отдельный backup/deployment credential, не обычный app runtime login.

```bash
PGHOST="$CLOUD_PG_HOST" PGPORT="$CLOUD_PG_PORT" PGDATABASE="$CLOUD_PG_DATABASE" \
PGUSER="$CLOUD_BACKUP_LOGIN" PGSSLROOTCERT="$CLOUD_TLS_CA_FILE" \
PGPASSFILE="$CLOUD_BACKUP_PASSFILE" \
  pnpm --silent backup:cloud create --output "$BACKUP_DIR" --key-file "$RECOVERY_KEY"
pnpm --silent backup:cloud verify --bundle "$CLOUD_BUNDLE" --sha256 "$CLOUD_PIN" --key-file "$RECOVERY_KEY"
pnpm --silent backup:cloud restore --bundle "$CLOUD_BUNDLE" --sha256 "$CLOUD_PIN" \
  --key-file "$RECOVERY_KEY" --output "$RESTORE_DIR"
```

Cloud source использует TLS verify-full и отдельный backup login. Restore проверить на отдельной DB: migration ledger, profiles/views/notes, revisions, membership epochs, RLS/grants, receipt replay, отсутствие deleted resources. Нижнеуровневый restore `--output` задаёт существующий private parent для нового offline directory, в отличие от full restore exact target. Сохранить installation/control digest identity для прежних commands. Измерить actual cloud RPO/RTO.

Отдельное упражнение rotation: изменить credential на сервере и обновить owner-only secret files, завершить прежние тестовые соединения и штатно перезапустить BFF/пересоздать runtime и provision pools с сохранением state. `cloudPool` читает DSN один раз; hot reload сменой файла не поддерживается. Проверить новый verified TLS connection и отказ старого credential. Event signer/domain, стабильные control/session keys и installation identity сохраняются.

## 13. Security gate на окончательном source и image digest

### 13.1. Требования

Полный gate включает production/development dependencies обоих lockfile, source secrets и все exact digest-pinned images Compose Linux/macOS/M0. Требуется ноль обнаруженных CRITICAL/HIGH и secret findings. Отсутствующий image, неподтверждённый scanner, DB старше 48 h или изменённый source inventory означает BLOCKED. Source-only PASS не закрывает images.

Исторические image findings и недоступные registry inputs сохраняются. Нельзя заменить tag на `latest`, отключить severity/secret scanner или молча добавить broad ignore ради PASS. Получить исправленный upstream digest либо воспроизводимую собственную сборку с pinned source/base/toolchain, SBOM и provenance. Если исправленной комбинации нет, оставить gate BLOCKED/FAIL; исключение не выдавать за выполнение заданного критерия нулевых HIGH/CRITICAL.

```bash
pnpm security:install --output /private/tools/trivy
pnpm security:scan --trivy /private/tools/trivy \
  --cache /private/trivy-cache --output /private/security-r1-final \
  --scope all --refresh-database
```

Output новый и вне checkout. Installer сверяет official archive/binary SHA из lock и не исполняет удалённый shell. Финальный scan выполняется после фиксации всех code/image changes; если scan выявил дефект, исправить и сформировать новый candidate.

### 13.2. Переквалификация изменённых images

| Образ/компонент | Обязательный повтор |
|---|---|
| PostgreSQL | SCRAM/TLS, migration ledgers/roles/RLS, persisted restart, concurrent commits, native/full/cloud restore |
| S3/MinIO | Exact bytes/KZG, conditional writes, retention/object lock, independent export и recovery |
| EL/CL/genesis | Полный M0, type 2/type 3, active fork, full blob retrieval, Registry code/domain, finality, A7 driver на этих версиях |
| Runtime/toolchain | Frozen installation, build/export ABI, native KZG/vector tests, relevant UI/API/ops regressions |

В public evidence сохраняются result/source-pins, DB hash/age, exact image digests, scanner version/exit codes и CVE/package/location/fix. Secret `Match`, `Code`, raw line и stack не сохраняются. Провести отдельную проверку собранного public evidence bundle перед передачей. Результат scanner ограничен данной базой/временем/scope и не является бессрочной гарантией.

## 14. Наблюдаемость, alerts и эксплуатационные упражнения

Настроить отдельный metrics token file 0600, `BB_METRICS_TOKEN_FILE`, `BB_RECOVERY_OBSERVATION_FILE` и непересекающиеся loopback worker ports `BB_PUBLISHER_METRICS_PORT`, `BB_READER_METRICS_PORT`, `BB_PRODUCER_METRICS_PORT`, `BB_CONSUMER_METRICS_PORT`. API `/metrics` находится на адресе соответствующего API, а не обязательно на Next gateway. Без ключа маршрут отсутствует; cookie/query/token обычной сессии доступ не дают. Read-only scrape не выполняет protocol mutation или новые RPC.

На целевой конфигурации проверить фиксированный series budget 512, no high-cardinality labels, редактирование structured logs, traceparent isolation и отображение неизвестных observations. Collection failure возвращает 503, сохраняет последние подтверждённые факты, устанавливает `collection_success=0`.

### 14.1. Cloud и draft metrics: действительная семантика

Все имена ниже имеют префикс `blobbus_`.

| Series | Проверяемый смысл |
|---|---|
| `cloud_requests_total`, `cloud_request_duration_seconds` | Завершённые HTTP responses и полное время BFF запроса по 10 фиксированным operation classes; retries считаются попытками |
| `cloud_errors_total` | HTTP 4xx/5xx; health HTTP 200 с business UNAVAILABLE не превращается в error counter |
| `cloud_conflicts_total` | Все HTTP 409 cloud commands, включая revision/idempotency/quota, не только CAS |
| `cloud_provisioning_failures_total` | Неуспех membership provisioning после auth/rate/input checks; process counter, не durable audit count |
| `cloud_pool_acquire_duration_seconds`, `cloud_pool_acquire_failures_total` | Фактический `pool.connect`, включая queue и connection setup; SQL failure после acquisition не считается acquisition failure |
| `cloud_pool_waiting` | Последний observed waitingCount на transaction boundary, не непрерывное измерение очереди |
| `cloud_last_successful_commit_timestamp_seconds` | Только после подтверждённого PostgreSQL COMMIT, включая read-only; до первого отсутствует, при UNKNOWN не обновляется |
| `job_drafts` | Committed SQLite DRAFT/PUBLISHED rows всех owners закреплённого app, включая явный ноль, не UI page size |
| `job_draft_command_failures_total` | Неуспешные HTTP create/update/delete/publish attempts с closed reason codes; replay тоже попытка |

Вызвать success/409/5xx/provision failure, создать/изменить/удалить/publish draft и сопоставить gauges с committed SQL inventory. Незавершённая/откатившаяся SQLite transaction не заменяет durable sample. Процессные counters сбрасываются для нового процесса; при прежнем наборе labels Prometheus наблюдает reset той же series. Timestamp появляется после нового настоящего commit. Никакая metric не присваивает VALID/FINALIZED/APPLIED и не заменяет audit/receipt.

### 14.2. Alerts и runbooks

Проверить фактическое срабатывание и доставку в согласованный операторский канал: FINALITY_CONFLICT→HALT/RB-04, LANE_CONFLICT/RB-07, UNKNOWN дольше 120 s/RB-01, quote старше двух observed heads/RB-03, scan без progress при трёх новых heads, ARCHIVE_CORRUPT/UNAVAILABLE, GAP и full backup старше 24 h. Для отправки сообщения третьему лицу требуется отдельное поручение; можно сначала сохранить локальный alert receiver evidence.

Оператор выполняет минимум одно диагностическое read-only действие, один restart, один recovery и разбор UNKNOWN/GAP по существующим runbooks. У operations сохраняются actor/reason/scope/revision/operationId. Preview/apply должен отклонять изменившиеся prerequisites; repeated command возвращает одну durable receipt. Метрики и alerts помогают обнаружить состояние, но не снимают HALT и не пропускают consumer cursor.

## 15. G6: эталонная производительность

### 15.1. Подготовка измерительного хоста

Нормативный профиль: 4 vCPU, 8 GiB RAM, SSD, PostgreSQL с WAL/fsync/synchronous_commit/full_page_writes, обычная авторизация и проверка подписей. Отдельная исследовательская машина может быть мощнее; её результаты не подменяют G6.

Исполняемый `apps/publisher/test/nfr-host.mjs` проверяет не рекламные параметры VM, а наблюдаемые ограничения:

- cgroup v2 CPU quota равна 4 CPU, с учётом ancestor quotas;
- memory limit равен `8589934592` bytes;
- `nproc` возвращает 4;
- storage наблюдаемой PostgreSQL data directory имеет `rotational=0`;
- data directory читается с подключённого сервера через `SHOW data_directory`, а не берётся из клиентского предположения.

Поэтому администратор должен создать наблюдаемый cgroup v2 с этими квотами и affinity на четыре доступных CPU, в котором работают и тестовый Node, и запускаемый им PostgreSQL. Просто VM с четырьмя ядрами при `cpu.max=max` не проходит текущую автоматическую qualification. Не менять verifier ради такого прохождения.

`TMPDIR` для тестовых кластеров размещается на фактическом SSD, доступном через `findmnt`/`lsblk`. Не использовать tmpfs. Проверить место под 100000 подписанных событий, indexes, WAL и raw reports. Запретить параллельные сборки, нагрузку исследовательской кампании и смену `dist` на время измерения.

Установить штатные `pg_config`, `initdb`, `pg_ctl`, `psql`, расширение `pg_stat_statements`, `openssl`, `findmnt`, `lsblk`, Node/pnpm. Launcher создаёт отдельные одноразовые PostgreSQL кластеры; основной рабочий data directory ему не передаётся. Запускать от обычного технического пользователя, которому разрешён запуск PostgreSQL, а не от root.

### 15.2. T-NFR-001 и T-NFR-002: команды

Из корня окончательной чистой сборки, уже внутри reference resource scope:

```bash
pnpm install --frozen-lockfile
pnpm build
sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS

export TMPDIR=/srv/blobbus-nfr/tmp
export BB_TEST_PG_TRANSPORT=tcp
unset BB_NFR_SMOKE BB_NFR_FULL_DIAGNOSTIC BB_NFR_REQUIRED_TRANSPORT
unset BB_NFR_SIGN_LAST BB_NFR_SMOKE_TICKS

pnpm test:nfr all /srv/blobbus-evidence/nfr-reference-r1-01
```

`/srv/blobbus-nfr/tmp` должен существовать на SSD и принадлежать исполнителю; output directory должен быть новым. При необходимости отдельного повторного запуска используются существующие selectors `admission` или `scheduler` с новым report directory. Успешный smoke допускается для подготовки, но его `SMOKE`/`DIAGNOSTIC` не заменяет финальную запись.

### 15.3. Критерии и артефакты G6

| Проверка | Условия | Критерий |
|---|---|---|
| `T-NFR-001` | 60 s warmup + 600 s measurement; 20 producer; concurrency 32; payload 1024 bytes; настоящий HTTP intake, signature и DB commit | Не менее 100 новых durable accepted events/s; server p95 ≤250 ms; отсутствие скрытого reject/потери; offered/stored IDs совпадают; duplicate не учитывается как новый acceptance |
| `T-NFR-002` | 100000 durable queued, 20 producer по 5000; 400 lanes; payload mix 256/257/1024/8191/8192; 600 полных ticks | p95 ≤100 ms; bounded discovery, в текущем harness максимум 4096 rows; полные payloads очереди не загружаются в RAM; сохранены slow ticks и query plans |
| `T-NFR-003` | Исправные DB/RPC, сохранённые queue/nonce/cursors, controlled crash/restart | RTO ≤60 s, committed events сохранены, ready только после reconciliation |
| `T-NFR-004` | Отдельный restore drill с последним доступным backup | Фактический RPO ≤24 h, RTO ≤4 h; перечислены восстановленные DB/keys/archive и исключения |
| `T-NFR-005` | Global cap, hot producer, slow RPC/archive, burst выше capacity | Bounded memory/queue; сохранены отказы по причинам, deadlines, backlog и drain; нет обещания штатного SLO при перегрузке |

`scripts/test/nfr.sh` автоматически выполняет T-NFR-001/002. T-NFR-003/004/005 относятся к отдельным recovery/fault сценариям общего ТЗ стенда; наличие первых двух отчётов не закрывает остальные три.

Для T-NFR-001 сохранить `admission.json`, `admission.json.gz`, command log, exact runtime inventory, SQL settings, CPU/RSS/IO/DB waits и raw request outcomes. Для T-NFR-002 сохранить `scheduler.json` со всеми 600 samples, query plans, discovery rows, memory и phase timings. В обоих отчётах `referenceSize=true`, `runtimeChangedDuringRun=[]`; проверяемая сборка должна соответствовать заявленному commit.

Если threshold не выдержан, сохранить FAIL и profile, локализовать bottleneck и сделать новую именованную попытку после исправления. Исторический diagnostic p95 75.655102 ms от 30 ноября на 9 CPU/tmpfs остаётся diagnostic и в таблицу нормативных PASS не переносится.

## 16. G7: полная simulation-кампания

### 16.1. Замороженная матрица

| Часть | Содержание | Группы |
|---|---|---:|
| Training | 150 ячеек W1–W5 × seeds 1001–1005; полный допустимый grid из 26 configurations | 750 |
| Held-out | Те же 150 ячеек × seeds 2001–2020; defaults и training-selected B0–B7 | 3000 |
| Research | 49 строк, 24 experiment IDs; smoke + 5 training + 20 held-out seeds | 1274 |
| Полный plan | Точная регенерируемая матрица | 5024 |

B0 `calldata_immediate_v1`, B1 `calldata_batched_v1`, B2 `blob_full_timeout_v1`, B3 `bam_like_v1`, B4 `auto_current_v1`, B5 `edf_drr_auto_v1`, B6 `amfs_adapt_v1`, B7 `blobbus_v1`. Основной contrast: B7 относительно B5. B5 имеет тот же selection/admission/fairness, позволяя отдельно проверить cost waiting.

Группа включает общий корпус и несколько policy executions, поэтому 5024 не является числом независимых событий или отдельных исполнений policy. Training содержит 19500 policy executions; defaults held-out 24000, дополнительно исполняются selected configs, если они не являются явными aliases defaults.

W1–W5 включают pseudorandom и zero-heavy-80% payload content и low/medium/high fee series. W6/W7 рассматриваются как отдельные fault series, W8 как preloaded boundary. Полный каталог берётся из `design.json`, `workloads.json` и `r1-campaign-v1.json`, а не восстанавливается из вручную сокращённой таблицы.

Один run: 120000 ms warmup + 1800000 ms измеряемых поступлений + 600000 ms drain. Всего 2520000 ms. Перезапуск сохраняет первоначальный clock. Не продлевать drain после просмотра результатов. Frozen finality model 768 s может оставить поздние расходы UNRESOLVED; такие данные сохраняются с неопределённой экономией.

### 16.2. Ресурсы и бюджет

Simulation не требует Ethereum funds, PostgreSQL или запущенного EL/CL. Требуются pinned Node/Python runtime, CPU, RAM и долговременное хранилище для signed corpus/journals/replay.

Прежняя оценка 10.18 TB является суммой аналитических оценок всех 5024 групп в старом файловом представлении; вместе с крупнейшим replay и резервом она составляла около 10.20 TB. Это не измеренный размер и не минимальное аппаратное требование приложения. Предложение выделить 12 TiB отменено для нового локального профиля указанием владельца. Точные исходные числа, формула и различие между пиковым рабочим объёмом и суммой накопленных результатов приведены в §24.1.

Новый обязательный предел составляет 150000000000 bytes для всего research/evidence store; ещё 50000000000 bytes выделяются окружению. Применяется последовательное исполнение с полным lossless сохранением, общими неизменяемыми входами, компактными журналами, потоковым анализом и проверкой. Простое разбиение запуска на партии без изменения представления сохраняемых данных недостаточно: накопленные данные тоже входят в 150 GB. Основной сценарий не зависит от внешнего архива. Подквоты и алгоритм резервирования определены в §24.2–24.6.

Достижимость полного объёма в этих пределах должна быть доказана LS-42 и LS-43; она не объявляется измеренным фактом. Прежняя оценка остаётся в историческом evidence. Новый preflight использует проверенный текущий рабочий набор и прогноз компактного накопления, не подменяет old estimate фиктивным числом. До реализации нового режима прежний `campaign.py` закономерно блокирует полный план на 150 GB.

`--memory-mib 2048` ограничивает heap дочернего Node, а не всю память ОС, Python, buffers и replay. Зафиксировать общий RAM/CPU лимит runner, peak RSS, CPU time, IO bytes и wall time. Полную длительность simulation нельзя вычислить умножением модельных 42 минут на группы: runner исполняет модель быстрее либо медленнее wall clock в зависимости от workload. Плановый срок уточнить по измеренным скорости/размеру репрезентативных заранее объявленных пилотов, не выбирая пилот по выгодному результату.

Модельные budgets/limits сохраняются из design: queue 100000, producer cap 5000, deadline 15000/60000/300000 ms, guard 2000 ms, normal reserve 20%, batch 126972 bytes, count 256, one blob. Simulation balance/budget и fee caps не переносить в funded network environment.

### 16.3. Подготовка неизменяемой сборки

Следующие команды capture/create существуют в текущем runtime. Они фиксируют прежний формат; сами по себе не включают LOCAL_150GB. Для нормативного нового запуска сначала завершить LS-37–42, использовать контроллер и profile §24.10, который вызывает квалифицированные capture/plan adapters новой версии. Не начинать многодневную кампанию старым runner в надежде, что `--max-runs 1` обойдёт общий preflight.

```bash
pnpm install --frozen-lockfile
pnpm build
sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS

python3 -B apps/benchmark-runner/analysis/capture_runtime.py \
  /srv/blobbus-study/runtime-r1-20261203

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  create /srv/blobbus-study/full-r1-20261203
```

Каталоги должны быть новыми. Сохранить выданный `planSha256` отдельно от mutable status и вывод команды. Во всех следующих командах использовать analysis именно этого snapshot. Runtime capture режима `SAME_HOST_PINNED_INSTALLATION` не является переносимым node_modules archive: на другом хосте зависимости восстанавливаются по lockfile, после чего fingerprint проверяется заново.

### 16.4. Выполнение, продолжение и проверка

Ниже показан существующий legacy CLI для чтения/проверки прежних кампаний. Это не команда запуска нового режима 150 GB. `PLAN_SHA256` заменяется точным значением из create, одинаковым во всей legacy серии. Новый workflow выполняется по §24.10–24.11.

```bash
python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  preflight /srv/blobbus-study/full-r1-20261203 \
  --plan-sha256 PLAN_SHA256 --min-free-bytes 1073741824

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  run /srv/blobbus-study/full-r1-20261203 \
  --plan-sha256 PLAN_SHA256 --memory-mib 2048 --min-free-bytes 1073741824

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  report /srv/blobbus-study/full-r1-20261203 --plan-sha256 PLAN_SHA256

python3 -B /srv/blobbus-study/runtime-r1-20261203/apps/benchmark-runner/analysis/campaign.py \
  verify /srv/blobbus-study/full-r1-20261203 --plan-sha256 PLAN_SHA256 --replay
```

Legacy preflight с exit 2 является ресурсной блокировкой, при которой runs не начинают. Он сначала требует сумму оценки всех оставшихся групп, а `--max-runs` применяется позднее. Поэтому существующие `--max-runs`, `--max-seconds`, `--max-storage-bytes` не являются реализацией нового ограничения. Нынешний `PAUSED` означает остановку campaign loop; прерванная группа может получить `STOPPED`. `--retry-incomplete` сохраняет старую попытку и исполняет группу заново, а не восстанавливает состояние симулятора посередине.

Для нового режима обязательны отдельные состояния `PAUSING`, `PAUSED_CHECKPOINTED`, `RESUMING`, атомарные checkpoints engine и capability `MID_RUN_RESUME`. Не превращать pause в окончание модельного времени, censoring либо новое scientific run. Контрольные точки, журналы и все предыдущие attempts сохраняются по §24. При `SIGKILL` незавершённый локальный шаг восстанавливается из durable journal; отсутствие полного подтверждённого cut не маскируется статусом успешного сохранения. Второй writer запрещён durable lock/fencing.

Все declared training ячейки должны закончиться до первого held-out. `selection.json` вычисляется по пяти training seeds, затем сохраняется общий immutable `training-release.json`. Отсутствие eligible configuration сохраняется как `NO_ELIGIBLE_CONFIGURATION` с defaults; это не успешная настройка. Нельзя вручную выбирать новую настройку, посмотрев held-out.

### 16.5. Обязательные ablations и крайние случаи

Сохранить все 24 experiment IDs/49 строк protocol matrix, включая:

- B7 без cost wait; всегда blob; всегда calldata;
- EDF без DRR, DRR без EDF; reservation 0/20/40%; per-lane fairness как отрицательный контроль;
- EWMA alpha 0.1/0.2/0.5; guard 1000/2000/5000 ms;
- archive verification off только как diagnostic overhead experiment без сопоставимых гарантий доставки;
- B6 prefix caps 8192/32768/65536/126748 marginal bytes;
- растущую цену, sparse tail, budget starvation;
- W6 duplicates 1%/10%, invalid signature, authorized conflicts, withheld predecessor, max payload;
- W7 outage/lost reply/archive/reorg и W8 queue/cap/ABI/stale/budget boundaries.

Каждая ablation меняет один фактор. `DIAGNOSTIC_VARIANT_SMOKE`, где большинство workloads сведено к W1-01, служит отладке исполнения и не считается полной нормативной серией.

## 17. G7: реальная локальная EL/CL серия

### 17.1. Матрица и исходное состояние

Для текущего поддерживаемого `electra` execution profile нормативный comparator план имеет 18 ячеек и 144 arms:

- W1-1, W2-20-256, W4-20-1: seeds 2001–2005, восемь policies для каждого seed;
- W6-duplicates-1, W6-duplicates-10, W7-outages: seed 2001, восемь policies.

Новый fork требует собственной квалификации, версии adapter/profile и отдельной серии. Ни совместимость, ни исторические gas constants не переносятся автоматически.

Каждый arm получает независимые disposable publisher DB, reader DB, payer, application/Registry context и начальный EL+CL snapshot. Для paired arms фиксируются одинаковые inputs, budgets, admission/reader/archive policy, image digests и snapshot provenance. Driver умеет продолжать run, но не восстанавливает snapshot и не очищает БД при resume. Предварительное восстановление соответствующего pristine snapshot входит в подготовку стенда. В профиле LOCAL_150GB одновременно работает один измерительный arm и только необходимая ему topology, включая дополнительные nodes A7/W7. Закрытые результаты переводятся в проверенное полное компактное evidence; старый active stack освобождается только после closure/UNKNOWN проверки §24.9. Постоянно хранить 144 активных стека не требуется.

Режим comparator: `LOCAL_DISPOSABLE_RESEARCH`, локальные loopback origins, настоящая PostgreSQL. Нужен операторский профиль с pins и `BB_RESEARCH_COMPARATOR_ENABLE=local-disposable-only`. Для каждого row сохранить фактический contextId, profileSha256, actor/control session file, publisher read-only DB credential file, workloadId, snapshot hash; для W7 fault configuration и его hash.

Budget каждой environment задаётся как exact decimal wei в `maxBudgetWei` и дополнительно ограничивается серверным enforceable ceiling. До start preflight сверяет worst-case estimate, actual balance, reserve и caps. Конкретный денежный лимит назначает ответственный за стенд по фактическим fee/cap observations. В evidence сохраняются ceiling/estimate/actual, а ключи и credential files не включаются в пакет.

### 17.2. Команды подготовки и исполнения

```bash
pnpm build
node apps/dashboard/dist/benchmark-network-comparison-cli.js identity \
  > /srv/blobbus-study/network-runtime.json
node apps/dashboard/dist/benchmark-network-comparison-cli.js matrix \
  > /srv/blobbus-study/network-matrix-template.json

node apps/dashboard/dist/benchmark-network-comparison-cli.js workload \
  W6-duplicates-1 2001 31337 0xREGISTRY_ADDRESS \
  /srv/blobbus-study/w6-input --local-disposable

node apps/dashboard/dist/benchmark-network-comparison-cli.js plan \
  /srv/blobbus-study/cells.json NETWORK_RUNTIME_SHA256 \
  /srv/blobbus-study/network-plan.json

node apps/dashboard/dist/benchmark-network-comparison-cli.js run \
  /srv/blobbus-study/network-plan.json PLAN_SHA256 \
  /srv/blobbus-study/stacks.json EXACT_STACKS_FILE_SHA256 \
  /srv/blobbus-study/network-results --allow-spend
```

Адрес и chainId в примере заменяются фактическим изолированным deployment. Workload generator сохраняет exact application/schema/workload и SHA256SUMS; inputs для остальных ячеек генерируются той же командой с соответствующими scenario/seed. `cells.json` и `stacks.json` заполняются по реальным prepared stacks, не по примерным placeholders. Canonical plan hash и hash файла с завершающим LF различаются: использовать pin нужного типа, выданный командой.

CLI выполняет arms последовательно. Для планирования 144 полных окна по 2520 s составляют 100.8 часов, без подготовки, reset, калибровки и повторов. Это арифметическая оценка измерительных окон, а не уже измеренный срок. В режиме LOCAL_150GB параллельные измерительные стеки запрещены. Пауза между arms безопасна; пауза посередине реального 42-минутного окна не позволяет растянуть или вырезать его часть. Можно дождаться завершения текущего arm через `after-unit` либо сохранить неполную попытку и впоследствии явно повторить только этот arm с новым attempt ID. Подробный контракт §24.9–24.11.

### 17.3. W7: необходимые настоящие воздействия

| Время от начала arm | Воздействие | Требуемое свидетельство |
|---|---|---|
| 240–300 s | EL proxy отдаёт 503 до upstream | Реальный отказ и успешное восстановление |
| 480–510 s | `eth_sendRawTransaction` доходит upstream, ответ теряется для caller | Фактический tx hash, время lost reply и durable publisher UNKNOWN |
| 720–840 s | Archive proxy отдаёт 503 | Фактическое обращение в окно и успешный ответ после него |
| 960 s | Reorg depth 1 выше finalized | Смена блока, сохранение родителя и прежнего finalized, новый согласованный EL/CL anchor |

Все клиенты должны идти через pinned proxies; обход proxy означает отсутствие нужного evidence. Reorg executable фиксируется по SHA-256 и запускается без shell; его успешный exit не заменяет chain observations. Нужна реализация реального reorg в управляемой EL+CL сети с выбранными client images. Это работа оператора конкретного стенда, которую нельзя воспроизвести synthetic RPC fixture.

`fault-evidence.sqlite` должен сохранить original runId/start и hash chain наблюдений. Перезапуск продолжает тот же clock; пропущенное окно становится `REORG_SCHEDULE_MISSED`. `TEST_CLOCK` не квалифицируется. Неполные воздействия остаются `OBSERVED_WITH_UNQUALIFIED_FAULTS`.

### 17.4. Аудит сетевой серии

```bash
node apps/dashboard/dist/benchmark-network-comparison-cli.js audit \
  /srv/blobbus-study/network-results PLAN_SHA256

python3 -B apps/benchmark-runner/analysis/network_comparison.py \
  /srv/blobbus-study/network-results --plan-sha256 PLAN_SHA256
```

Сохранить все 144 arm/result/receipt/journal, runtime inventories, исходные admission outcomes, фактический batch algorithm, membership, EL receipts, CL anchors, reader verification и fault evidence. Матрица должна быть полной. Отсутствующий arm, неполное наблюдение или неподтверждённый fault остаются в отчёте.

Последовательные реальные arms не получают идентичные будущие fee snapshots, поэтому `causalFeeEffectClaim=false`. Runner не наблюдает external business consumer: `applied=null`, consumer latency неизвестна. Если в итоговом исследовании заявляется business application metric, добавить отдельную настоящую инструментализацию consumer, clock-offset record и соответствующую versioned series, не заполнять пропуск временем receipt/reader.

## 18. Gas calibration и testnet qualification

### 18.1. Калибровка

Существующий `pnpm --silent bench -- report gas-calibration` воспроизводит исторические шесть Electra receipts с тремя genesis, один fit и пять checks. Его повтор полезен для проверки сохранных inputs, но не создаёт новую живую калибровку.

На каждой заявляемой fork profile требуется отдельная новая серия: одинаковые exact calldata/blob inputs, pinned Registry code/ABI, exact encoded call bytes, реальные `gasUsed`, `effectiveGasPrice`, `blobGasUsed`, `blobGasPrice`, receipt status и canonical/finality anchor. Варьировать допустимые batch sizes и payload content/ABI boundaries в заранее объявленном calibration plan. Записать modeled vs observed gas по каждой транзакции и error distribution; fit и check inputs отделить до анализа.

При расхождении model/actual gas не скрывать ошибку средним: ограничить claim соответствующим fork/input domain либо оформить исправление модели как новую версию эксперимента. Исторические six receipts и отрицательные результаты сохранить.

### 18.2. Testnet

Подготовить минимум три допустимых размера batch для обоих транспортов. Frozen design задаёт 1, 8 и 32 события: итого минимум шесть комбинаций transport/count на квалифицируемом fork. Каждая комбинация должна пройти настоящую отправку, independent retrieval, BB-1 decode/signature verification, canonical finality и receipt arithmetic.

Нужны реальный TESTNET environment, разрешённый выделенный payer с enforceable budget, подтверждённые endpoints/capabilities и отдельный reader. Приватный CLI `LOCAL_DISPOSABLE_RESEARCH` не следует переименовывать в testnet runner; текущий публичный network путь работает с `blobbus_v1`, а testnet transport qualification выполняется штатным qualified transport/deployment path.

Зафиксировать заранее batch input/domain, transport, count и deadline. После run проверить фактический transaction type и count в decoded Registry call, а не только requested parameters. Для blob получить настоящий blob/proof из поддерживаемого источника, сопоставить commitment/versioned hash и bytes. Сохранить tx hash, block hash, EL/CL genesis/fork, decoded batch hash, independent reader result и actual cost. Публичные test fixture keys не использовать с funded accounts.

Testnet подтверждает сетевую исполнимость и арифметику, а не причинный экономический выигрыш относительно других policies. Cost column testnet не смешивается с simulation/local EL+CL. Если доступ, funding scope или поддерживаемый active fork отсутствует, сохранить конкретный `BLOCKED`, продолжая остальные разрешённые локальные работы.

## 19. Метрики и правила анализа

Первичны абсолютные costs, achieved throughput, coverage и задержки. Относительные проценты допустимы только после проверки denominators и comparable cohort.

| Группа | Обязательные данные и правила |
|---|---|
| Стоимость | `gasUsed × effectiveGasPrice + blobGasUsed × blobGasPrice`; точные integer wei; data/checkpoint/revert/duplicate subtotals; paid orphan history отдельно от canonical debit |
| Бюджет | Finalized, provisional, upperReserved и UNKNOWN раздельно; cap/estimate не выдаётся за actual spend |
| Экономическое сравнение | Непустые одинаковые completed offered IDs, одинаковый coverage, settled ledgers; при UNRESOLVED либо нулевом denominator значение `null`; raw failures остаются |
| SLO | Deadline от durable acceptedAt/policyVersion; denominator все accepted, deadline которых наступил к horizon; pending due считаются misses; RPC acceptance не заменяется inclusion/finality |
| Задержка | Outbox→submit→accepted→RPC→included→finalized→verified→applied; conditional quantiles подписаны; right-censored count и нижние границы ожидания; unknown clock offsets и negative observations не скрываются |
| Fairness | Producer-level marginal ABI bytes/weight; отдельные delivered FINALIZED и scheduler-selected series; eligible active set и исключения; Jain undefined при n=0/zero service |
| Fairness tails | 60 s windows, min/max normalized service, per-producer p95/max wait, longest eligible no-service, zero-service windows и starvation counters; EDF и DRR credits не смешиваются |
| Utilization | ABI bytes, payload bytes, frame/header/field padding отдельно; fill ratio не называется payload utilization |
| Ресурсы | CPU/RSS/IO/RPC/archive physical units; денежная конверсия только с явно датированным тарифом, отдельно от network wei |

Статистика: независимая единица seed/run внутри одной workload/content/fee/source/experiment cell, paired bootstrap 10000 resamples, seed 73181, 95% CI. Все объявленные pairs сохраняются. Если хотя бы одна метрика пары undefined, нельзя строить CI по удобному подмножеству оставшихся пар. Network CI требует не менее пяти независимых seeds. Не смешивать разные workload families/fees/content/source в общий процент.

Для p99 с менее чем 10000 completed samples обязательны отметка нестабильности и число tail observations. При CI, пересекающем ноль, убедительный выигрыш не установлен. Если стоимость ниже, а misses/p95 хуже, показать trade-off. Допуск SLO фиксируется до held-out; вводить удобный допуск после анализа нельзя.

## 20. Независимый повтор и итоговый комплект

Другой исполнитель на чистом окружении повторяет минимум W1, W4 и одну fault series. Ему передаётся manifest с точными versions, protocol/analysis/runtime hashes, seeds, inputs и одной документированной командой replay. Secrets не входят в пакет.

Simulation должна дать одинаковые decisions, batch identities и integer cost. Реальная сеть сравнивается по инвариантам, покрытию, receipt arithmetic и статистике; совпадение block timestamps не требуется. Reviewer отдельно проверяет соответствие quoted claim фактическому источнику и completeness.

Итоговый архив evidence должен содержать:

1. Release commit, immutable source/build/runtime inventory, lockfile, pinned images/setup, plan/config/analysis hashes.
2. Reference host profile, NFR raw histograms/samples/counters, commands/exit codes и отчёт по T-NFR-001..005.
3. Full simulation `plan.json`, `runs/`, `receipts/`, `selections/`, `training-release.json`, `logs/`, versioned `reports/`, сохранённые incomplete attempts. Это полный логический состав; в новой версии §24 он хранится в автономном обратимом compact store и открывается потоково. Одновременная распаковка всех `runs/` не требуется и не разрешена в LOCAL_150GB.
4. Network plan и все 144 arms, snapshot preparation provenance, actual algorithms/membership, receipts, reader/fault evidence.
5. Per-fork gas calibration, separate testnet combinations и ограничения actual fee comparison.
6. Скрипты построения каждой таблицы/графика, абсолютные и paired outputs, coverage/censoring/refusal/fairness tables, H1–H4 с подтверждёнными и неподтверждёнными выводами.
7. Отдельное заключение независимого reviewer, known limitations и SHA256SUMS всех передаваемых файлов.
8. Полный storage closure manifest, decoder и его pinned зависимости, точные hashes/lengths восстановимых streams, roundtrip attestations, журнал pause/resume, high-water accounting обеих квот, доказательство отсутствия внешнего spill и итоговая проверка всех LS-37–43.

### Условия завершения

G6 закрывается при воспроизводимых reference measurements и выполнении его thresholds, с подтверждёнными runtime/host/raw data и остальными NFR сценариями. G7 рассматривается после полной матрицы, достоверных live/testnet/calibration evidence, корректного анализа и независимого повтора. `COMPLETE` simulation означает полноту конкретного объявленного плана; оно не является автоматическим G7 PASS.

ТЗ не требует положительного процента экономии. Если исследование не подтвердило H1 либо выявило проигрышные режимы, эти выводы являются допустимым результатом завершённого исследования. UNRESOLVED, budget starvation и неудачная настройка остаются в данных и ограничивают утверждения. Самовольно убирать baseline, сокращать матрицу, увеличивать наблюдение задним числом или подменять source ради итогового PASS нельзя.

## 21. G8: чистый release bundle, обновление и техническая передача

### 21.1. Сборка конкретного кандидата

Выполнять из доверенного checkout с Git объектом `RELEASE_COMMIT`, собранными workspace packages, обоими frozen installs, native c-kzg/Foundry/PostgreSQL tools. Output должен быть новым и вне checkout. Подставить полный commit, а не изменяемое имя ветки.

```bash
pnpm --silent release:prepare --commit "$RELEASE_COMMIT" --output "$CANDIDATE"
pnpm --silent release:verify --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" --integrity-only
```

`CANDIDATE_SHA256` берётся из успешного prepare и передаётся verifier отдельно. Сборщик архивирует выбранный commit, восстанавливает lockfiles, собирает приложения, проверяет native verification/vector/contract path, миграции свежих PostgreSQL/SQLite и повтор, переносимые Benchmark Lab inputs/exports, SBOM и notices. Наличие `release.json` без успешной проверки не считается готовой поставкой.

Сверить source/build inventory, executable bits, protocol/schema bytes, both lockfiles/SBOM, OCI pins, ABI/metadata/creation/runtime bytecode, migration ledgers и config hashes. Различие Next BUILD_ID между отдельными сборками допустимо; передаётся digest конкретной поставки. `INTEGRITY_VERIFIED` удостоверяет целостность архива, а не полноту G0–G8.

Если нужен live profile, после квалификации подготовить profile snapshot и новый manifest той же build:

```bash
pnpm --silent release:configure --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" \
  --config "$RUN/profile/profile.json" --output "$NEW_CANDIDATE"
```

Команда меняет только проверяемую конфигурацию и сама проверяет поставку перед публикацией. Не редактировать release.json/files hashes вручную. Не вставлять endpoint credentials в переносимый profile.

### 21.2. Установка другим исполнителем

Другой инженер получает bundle и pin независимым каналом. В новой директории развернуть `source/` и `build/`, выполнить frozen install, восстановить только необходимые private secrets и profile, применить штатные миграции. Не копировать работающую DB как «чистую установку». При offline установке заранее заполнить pnpm store и Chromium; флаг offline не отменяет Docker/Kurtosis images.

```bash
bb_installed_runtime=$(mktemp -d)
cp -a "$CANDIDATE/source/." "$bb_installed_runtime/"
cp -a "$CANDIDATE/build/." "$bb_installed_runtime/"
cd "$bb_installed_runtime"
pnpm install --frozen-lockfile
node --test scripts/release/benchmark-inputs.test.mjs
pnpm --filter @blobbus/dashboard exec playwright-core install chromium
BB_TEST_PG_TRANSPORT=tcp bash packages/db/test/postgres.sh ../../apps/dashboard/test/browser.test.mjs
```

Этот browser harness использует временные DB и подтверждает перенесённый build/Benchmark inputs. Отдельно выполнить A1 на выбранном target installation: initial owner, accounts, readiness, сохранение state и ограниченный scoped smoke. В архиве без `.git` `make setup` → `make start` использует обычный lifecycle; не ожидать поведения disposable main demo.

Для live installed qualification из доверенного исходного checkout:

```bash
pnpm --silent release:test:electra --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" --offline
```

Если offline store не подготовлен, убрать `--offline` и фиксировать network dependencies; не объявлять offline повтор состоявшимся. Команда разворачивает Registry из поставленного artifact, запускает установленные приложения, получает live blob/finality/consumer evidence и повторно сверяет bytes установки. Сохранить только allowlisted `installed-application.json`, `publication.json.gz`, `publication-replay.json`, `capabilities.json`, `registry-observation.json`, безопасные browser screenshots. Private runtime catalog целиком не экспортировать.

### 21.3. Upgrade/rollback/forward repair

На отдельной предыдущей поддерживаемой установке подготовить queued events, UNKNOWN attempts, active leases, consumer cursors/ACK outbox, policy history и частично доступные archive objects. Получить current operation revision, pause intake/dispatch штатным dry-run/apply, снять и проверить полный backup. При pause signed transactions могут включиться; их bytes/families сохраняются.

1. Остановить старый launcher штатно; убедиться, что нет второго writer.
2. Применить только additive migrations нового release, проверить неизменный старый ledger prefix.
3. Запустить новую версию с прежней installation identity и текущими scoped credentials. Дождаться reconciliation, проверить backlog/cursors/receipts и `/health/ready`.
4. Проверить совместимый rollback только если schema допускает его. Несовместимый binary должен отказаться до готовности (`MIGRATION_INCOMPATIBLE`); downgrade command возвращает `MIGRATION_DOWNGRADE_UNSUPPORTED`.
5. При несовместимости сохранить остановленный writes scope и выполнить совместимый forward repair либо изолированный restore с reconciliation; не удалять migrations/attempts/history.
6. Повторить один unknown operation с прежним key/body, убедиться в одной receipt и одном effect. Resume требует новой фактической revision и проверки prerequisites.

Доказательства: before/after ledgers, immutable state hashes, pause/resume receipts, startup refusal несовместимой версии, backup/restore/repair timings, отсутствие nonce reuse и повторного consumer effect. `pnpm test:ops:recovery` является локальной регрессией этой процедуры, а не протоколом выполненного upgrade пользовательского deployment.

### 21.4. Решение проверяющего

Создать dossier с `acceptance.json`, индексом evidence и detached `acceptance.sig`. Формат `blobbus-release-review-v1`: scope R1, decision ACCEPT/BLOCKED/FAIL, candidateSha256, commit/buildSha256/configSha256, reviewedAt с timezone, реальные reviewer/owner, files SHA-256, capabilities/deployedRegistry/deploymentArtifact/targetMigrations и записи requirements/tests/gates.

Каждая requirement запись связывает конкретный REQ со source implementation paths, test IDs, assertion и evidence. Gate summary без покрытия обязательных technical P0/P1 недостаточен. Все S0/S1 должны быть RESOLVED; принятые S2/S3 описываются с evidence/disposition и не отменяют обязательные invariants. Для ACCEPT нужен tag на тот же commit и полный комплект. Подпись формирует реальный уполномоченный reviewer своим ключом; технический агент не изображает чужое рассмотрение.

```bash
ssh-keygen -Y sign -f "$REVIEWER_KEY" -n blobbus-release "$DOSSIER/acceptance.json"
mv "$DOSSIER/acceptance.json.sig" "$DOSSIER/acceptance.sig"
pnpm --silent release:verify --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" \
  --acceptance "$DOSSIER" --acceptance-sha256 "$ACCEPTANCE_SHA256" \
  --allowed-signers "$TRUSTED_SIGNERS"
```

`ACCEPTANCE_SHA256` передаётся независимо; allowed signers не берётся из самого недоверенного dossier без подтверждения. `REVIEW_VERIFIED` подтверждает проверенное signed решение. BLOCKED/FAIL также можно корректно подписать с конкретными gate observations. Отсутствие reviewer/полного комплекта остаётся BLOCKED, а не автоматическим ACCEPT по сумме тестов.

### 21.5. Handover

Передать runnable setup, профили с placeholders secrets, ownership signer/payer/archive/backups/DB/fork upgrades, incident/runbooks, восстановленные примеры, budget/retention limits и known limitations. Зафиксировать исполнение оператором одного restart, recovery и разбора UNKNOWN/GAP. Приложить exact evidence index/checksums и доступ к полному автономному compact pack, место хранения private originals и срок доступа проверяющего. Передача проверяющему выполняется потоково/частями без второй полной распаковки на рабочем диске. Независимая recovery copy обязательна по §12.3; дополнительная полная копия research archive на внешнем носителе является отдельно выбранным backup target, не скрытым условием работы в 150 GB.

Границы продукта остаются явными: EOA-only, один appId и blob на batch/tx, independent verification и локальная exactly-once граница consumer, доверенный canonicality source, заявленный срок собственного архива. Подпись события не доказывает истинность прикладного вычисления. Ни технический release, ни screenshot не являются фактом состоявшейся защиты.

### 21.6. Настоящее исполнение внешнего CI окончательного commit

Наличие workflow YAML и локальное выполнение тех же тестов не закрывают внешний CI. Для оставшейся задачи `BB-004` требуется наблюдаемый запуск в принадлежащем пользователю репозитории на конкретном `RELEASE_COMMIT`. Существующие workflows:

| Workflow | Файл и triggers | Обязательные artifacts |
|---|---|---|
| `BlobBus checks` | `.github/workflows/check.yml`; `push`, `pull_request` | `property-samples`, `research-browser-evidence`, `protocol-and-registry` |
| `Security qualification` | `.github/workflows/security.yml`; `push`, `pull_request`, `workflow_dispatch` | `security-qualification` |

Оба job используют `ubuntu-24.04`, timeout 60 минут, `contents: read`, SHA-pinned actions и `actions/checkout` с `persist-credentials: false`. Сохранить фактический workflow blob SHA и настройки runner/permissions. Не изменять их для обхода падающей проверки и не выдавать локальный runner smoke за запуск GitHub Actions.

Порядок выполнения:

1. Владелец указывает repository, authorized ref, доступ к Actions и retention/expiry artifacts. Проверить, что source уже расположен в разрешённом private/public repository. Новая публичная публикация кода, выдача доступа третьим лицам и создание сторонних аккаунтов этим пунктом не предполагаются.
2. Запустить существующие workflows для окончательного commit через разрешённый push/PR workflow; security дополнительно допускает ручной `workflow_dispatch`. У `BlobBus checks` ручной trigger отсутствует. При PR сохранить head SHA и фактический checkout/merge SHA: результат на другом commit не считается проверкой final release без отдельного запуска на его ref.
3. На runner проверить фактические версии Node/pnpm, native KZG build/setup, PostgreSQL utilities, Python, Go/MinIO metadata, Foundry/solc и Chromium с системными dependencies. Workflow устанавливает часть инструментов, а доступность остальных на runner должна быть подтверждена успешными steps и inventory. В untrusted PR не передавать production secrets, funded payer keys, deploy tokens или private DB credentials.
4. Дождаться всех обязательных steps: frozen installs, specification/course integrity, lint/typecheck/build, doctor/config, infrastructure/dev/inventory, properties/coverage, PostgreSQL integrations, research durability/replay/browser, replacements, backup/recovery, cloud TLS, S3/MinIO, E2E, contracts/vectors и security scope all. `pnpm course:check --integrity-only` проверяет сохранность учебных artifacts и не означает прохождение C-gates.
5. Скачать четыре named artifact groups, проверить внутренние `SHA256SUMS` у `protocol-and-registry` и сформировать внешний SHA-256 manifest для всех полученных artifacts. Сохранить job/run IDs, URLs, head/checkout SHA, branch/event, start/end timestamps, step conclusions, exit codes, runner image/version и срок доступности. Secrets/temporary signed payloads в публичные логи и exports не включать.
6. При failure сохранить reports, seed/input/runtime pins и доступные artifacts до исправления. В текущем workflow property/research browser uploads предусмотрены после failure своего шага, security upload имеет `if: always()`. Если failure произошёл раньше создания report, отсутствие файла обозначить явно, а не создавать положительный пустой report. Исправление получает новый commit/run; прежний failure остаётся в реестре.

**PASS:** обе реальные workflow серии завершены успешно на final release inputs, все обязательные steps исполнились без `disabled`, скрытого `continue-on-error` или пропуска assertions; четыре группы artifacts доступны и проверены. Security соответствует zero HIGH/CRITICAL/secret findings на всех final image digests и source. Назначен владелец архивации evidence до expiry.

**FAIL:** шаг завершился с нарушением, job превысил timeout, source/head pins не совпали либо обязательный artifact отсутствует после успешного заявленного шага. Исправить причину, а не удалить step или скрыть findings. Изменение workflow/runner/toolchain требует нового pinned run и записи причины.

**BLOCKED:** нет repository/ref/runner permissions, Actions недоступен либо отсутствует доступ к необходимому registry. Записать владельца, конкретное отсутствующее разрешение и следующий разрешённый trigger. Это не требует автоматической публикации репозитория. Внешний CI не заменяет reference G6, полную G7, независимую установку или фактический DR пользователя.

## 22. Контроль полноты A1–A14 и порядок закрытия

| Сценарий | Минимальный проверяемый результат | Где выполняется |
|---|---|---|
| A1 | Чистая установка другим исполнителем, auth, domain/schema/build pins, initial owner и READY | §§6–7,21 |
| A2 | Реальный BLOB, 60 identities, 6 cursors sequence10, 18 COMPLETED/6 CREATED, independent reader/consumer | §10.3 |
| A3 | Те же events через CALLDATA, 120 occurrences/60 effects, оба actual expenses | §10.4 |
| A4 | seq3 до seq2: остановка cursor на1, затем до3; intake gap отдельно409 | §10.5 |
| A5 | Две разрешённые signed версии, сохранное evidence/conflict, без второго effect | §10.5 |
| A6 | Все commit/send/ACK crash boundaries, UNKNOWN и safe nonce/retry | §12.1 |
| A7 | Настоящая pre-final competing branch, orphan/replay; отдельно controlled finalized contradiction/HALT | §11 |
| A8 | Пустой reader без publisher DB, archive bytes verification, исходная projection и 6 signed prefixes | §§12.2–12.4 |
| A9 | Network + оба archive недоступны: UNAVAILABLE/GAP, без фиктивной completeness; recovery | §12.2 |
| A10 | G6 reference measurements и G7 полная программа с отрицательными исходами | §§15–20 |
| A11 | Реальный local create/read/update/delete и сохранность после restart | §8.1 |
| A12 | Publish/edit/delete race, единственный immutable snapshot/outbox/event и idempotent retry | §8.1 |
| A13 | Owner account→login→password/logout→membership/cloud profile, честная partial failure | §§7.3,8.2–8.3 |
| A14 | Shared view/note на реальных клиентах, CAS, outage, remote persistence и isolation | §§8.2–8.3,12.5 |

Рекомендуемый порядок исполнения:

1. Зафиксировать inputs, доступы, оба дисковых лимита и все owned paths, clean checkout и G0 preflight; устранить ошибки сборки/config. До полного запуска разработать и квалифицировать средства §24, затем выполнять приёмку с нуля на окончательном release.
2. Проверить security кандидатов images; подготовить окончательные pinned images, выполнить релевантную переквалификацию и заморозить runtime.
3. Выполнить локальные unit/integration/contract/browser/fault/backup regressions и APP/CLOUD целевого размещения; квалифицировать существующие внешние CI workflows на окончательном commit с сохранением artifact groups.
4. Выполнить M0 и A1–A6, A8/A9 на отдельных fixtures; разработать/квалифицировать A7 driver и повторить affected live checks.
5. Провести целевой backup/DR, observable alerts, credential/release transition, reference G6.
6. После LS-42 зафиксировать отдельный research runtime, затем полные simulation/live/testnet/calibration/reviewer работы G7. Использовать LOCAL_150GB, durable checkpoints и последовательный план; объём матрицы сохраняется. Сверить общую сохранность/квоты LS-43 перед итоговым ACCEPT.
7. Создать clean candidate, выполнить installed qualification/handover, final source/images scan применимого pinned release и подписанное решение G0–G8.

Документированный fail не разрешает переставить scope ради PASS. При blocked дорогостоящем G7 завершить доступные этапы, сохранить ресурсный preflight и точный перечень отсутствующих inputs. Checklist отражает фактические статусы задач, а не предполагаемые возможности кода.

## 23. Отдельные учебные C-gates и критерий завершения задания

Техническое ТЗ включает APP/CLOUD функции и их фактическую проверку, но не подготовку/переделку отчёта, презентации, UML exports учебного комплекта, rehearsal выступления или внешнюю сдачу. Они учитываются отдельным coursework record:

| Gate | Граница относительно этой работы |
|---|---|
| C0 | Подтверждённая тема/календарь/полный scope, реальные реквизиты; не выводится из engineering PASS |
| C1 | Рабочая система/local CRUD/cloud/UI; технические evidence этого ТЗ могут использоваться, учебные UML/artifacts проверяются отдельно |
| C2 | Отчёт и оформление; вне настоящего задания |
| C3 | Учебный evidence/reproducibility; допускает ссылки на технический комплект, отдельное решение |
| C4 | Репетиция и live demo выступления; вне настоящего задания |
| C5 | Реальная загрузка/защита/результат; только внешнее фактическое подтверждение |

Полнота данного задания определяется устранением доступных программных дефектов и выполнением всех доступных technical tasks с evidence. Невыполненные обязательные стендовые шаги должны иметь конкретную причину BLOCKED/NOT_RUN, owner, необходимый input, следующую команду/действие, критерий и ожидаемые artifacts. Полный R1 ACCEPT возможен только после снятия этих блокировок и прохождения исходных обязательных критериев. Документ, checklist, smoke или выбранный subset не выдаются за завершённую квалификацию.

## 24. Полный локальный цикл при 150 GB + 50 GB с остановкой и продолжением

### 24.1. Основание, смысл лимита и отличие от прежней оценки

Прямое уточнение владельца от 03.12.2026 устанавливает 150 GB вместо прежних 10 TB и ещё 50 GB на сопутствующие данные. Основной сценарий должен завершать всё ТЗ на этой машине, сохранять промежуточный результат в полном объёме, поддерживать пользовательскую остановку и последующее продолжение. Нет обязательного внешнего диска, сетевого архива либо облачного bucket для разгрузки квоты. Дополнительная копия по желанию владельца допустима, но не используется для получения `LOCAL_150GB PASS`.

Текущая оценка получается из `apps/benchmark-runner/analysis/campaign_plan.py`:

```text
groupEstimate = ceil(expectedOffers *
  (2 * expectedPayloadBytes + 4096 + 2048 * policyCount)) + 1048576
```

Это аналитическое ожидание входной нагрузки и allowance на метаданные; оно не является фактически измеренным размером или строгой верхней границей. `campaign.py:preflight()` суммирует оценки всех pending groups до применения `--max-runs`. Зафиксированы `10181999243264` bytes retained output, `14156824576` bytes крупнейшей группы для replay и `1073741824` bytes резерва. Итого прежняя проверка требовала `10197229809664` bytes, около 10.20 TB. Исходный протокол проверки хранится в `infra/evidence/r1-completion-2026-12-03/resource-preflight/`.

Числа относятся к разным величинам:

| Величина | Значение для нового процесса |
|---|---|
| Логический объём всех исходных потоков | Может превышать 150 GB; не требуется одновременно материализовать его в обычных файлах |
| Полное сохраняемое представление | Все результаты в обратимой компактной форме, вместе с индексами, зависимостями декодера и отрицательными попытками; входит в 150 GB |
| Пиковый рабочий объём | Сохраняемое представление плюс active data, checkpoints, replay, pack staging, logs и reserve; никогда не больше 150 GB |
| Окружение | Код, зависимости, images, рабочие БД/узлы, snapshots и caches; никогда не больше 50 GB |

Нынешний вход уже общий для arms одной группы, а журналы уже используют gzip. Следовательно, нельзя обосновывать новую вместимость одной командой ZIP или делением на небольшие каталоги. Требуется новый физический формат и новые readers/resume adapters. Он не сжимает BB-1 wire payload или ABI: протокольные байты, модель, frozen matrix, seeds и критерии сохраняются.

В этой редакции `LOCAL_150GB` является целевой capability со статусом `IMPLEMENTATION_REQUIRED`. Удаление прежнего суммарного preflight без замены проверкой рабочего набора и накопления запрещено. Примерная экономия места по маленькой серии не закрывает проверку всей кампании.

### 24.2. Два бюджета и полный учёт путей

Лимиты задаются целыми bytes: research `150000000000`, environment `50000000000`. Это примерно 139.70 GiB и 46.57 GiB соответственно. На исходно подготовленной ОС надо иметь доступ к этим 200 GB для проекта; reserve уже включён в числа, отдельные обязательные дополнительные гигабайты не добавляются. Существующая ОС и личные файлы не входят в проектный бюджет, но уменьшают фактическое свободное место и проверяются до старта. Новые project-owned записи нельзя спрятать в системных каталогах.

Начальное распределение research budget:

| Область | Bytes | Назначение |
|---|---:|---|
| Retained | 90000000000 | Все уникальные durable evidence, общие objects, dictionaries, control/incident history, manifests/results, checkpoints, failed attempts, reports и импортированная история |
| Active | 30000000000 | Одна рабочая группа/arm, генерация и ещё не закрытые bounded journal segments |
| Replay | 15000000000 | Один независимый поток replay/проверки, временные его части, без копии всей кампании |
| Staging | 10000000000 | Атомарная упаковка, восстановление и смена индексов, незавершённые export parts |
| Emergency | 5000000000 | Последняя durable запись, закрытие segments, WAL/index recovery и безопасная остановка |
| Всего | 150000000000 | Пиковое одновременное использование всеми исследовательскими процессами |

Начальное распределение environment budget:

| Область | Bytes | Назначение |
|---|---:|---|
| Source/toolchain | 12000000000 | Checkout, Git objects нужного выпуска, зависимости, dist, Node/pnpm/Python/native/browser tools и отдельная установленная runtime copy decoder |
| Images/build | 10000000000 | Pinned container images/layers и контролируемый build cache |
| Active services | 12000000000 | Нужная текущему шагу EL/CL topology, PostgreSQL/SQLite/WAL, MinIO и service logs |
| Snapshots/restore | 8000000000 | Pristine snapshot, verified recovery material, единственный restore drill target и ограниченный release staging |
| Auxiliary cache | 3000000000 | Security DB, install/download parts, временные инструменты и технические журналы |
| Emergency | 5000000000 | Место для graceful database shutdown, WAL и crash/reconciliation metadata |
| Всего | 50000000000 | Всё сопутствующее проектное использование |

Это квоты проектирования, не утверждение о замеренных размерах компонентов. Изменять распределение между строками допускается только явной versioned записью профиля с проверкой сумм; hard limits владельца не меняются. Перекладывать research output в 50 GB окружения для обхода лимита нельзя. При переносе рабочего service snapshot в постоянное evidence место резервируется в обеих областях до verified transition, затем освобождается только дубликат.

Полная переносимая decoder/dependency closure, необходимая для открытия research pack, относится к retained 150 GB. Если она отдельно установлена для исполнения, runtime copy учитывается также в 50 GB по фактическим bytes. Shared immutable object можно учитывать однократно только по явно закреплённому storage owner без обхода квоты. Единственная зависимость в удаляемом `ENV_ROOT` не делает research pack автономным.

`storage-map.json` перечисляет canonical path, filesystem/device, project quota ID либо эквивалентный механизм, owner, category и все процессы-писатели. Обязательны `STUDY_ROOT`, `ENV_ROOT`, `TMPDIR`, `TMP`, `TEMP`, pnpm store, compiler/browser caches, Docker data root и build cache, Docker log path, Kurtosis volumes/logs, PostgreSQL data/WAL/tablespaces, SQLite DB/WAL/SHM, MinIO, Trivy cache, backup targets, export/replay directories. Путь вне карты блокирует соответствующую capability. Символическая ссылка за пределы roots не позволяет обойти учёт. Shared inode/object учитывается один раз только при доказанном общем ownership; CoW snapshot учитывается по worst-case private growth либо реальной enforced quota, а не как бесплатная копия.

Основная установка использует новые принадлежащие ей каталоги и выделенные container storage targets. Нельзя менять data root действующего чужого Docker daemon, удалять его volumes или запускать общий `docker system prune`. Если нужная изоляция недоступна, фиксируется `BLOCKED_STORAGE_ISOLATION`, а не вынос данных за лимит. При работе на одном физическом томе действуют оба индивидуальных лимита, общий предел 200 GB и проверка физического свободного места/inodes. Runtime writer не имеет права менять quotas.

Контроль должен опираться на enforceable filesystem/project/volume quotas или эквивалентно ограниченный выделенный storage. `du`, `st_size` и опрос раз в секунду сами по себе не предотвращают превышение. Для отчёта сохраняются и logical bytes, и allocated blocks, и показания механизма квот, и high-water marks. Дополнительное служебное место самих volumes/metadata также учитывается; «150 GB данных плюс неучтённый второй архив» недопустимо.

### 24.3. Что сохраняется в полном объёме

Для каждого task/arm/attempt обязательны исходные параметры, exact source/runtime/config/plan digests, signed input cohort, fee/failure traces, все admission/decision/sender/reader/consumer observations, cost/reservation/receipt lineage, rejected/censored/unresolved данные, контрольные точки, результат и verification receipt. Сохраняются stdout/stderr, фактические progress/control events, команды и их outcomes, исходные ошибки, потерянные ответы и physically survived partial tails. Секреты остаются в закрытом разделе с прежним доступом; публичный экспорт содержит только разрешённую редакцию, которая не подменяет полный private evidence store.

Отрицательные и дорогие runs, failed/incomplete attempts, empty cohorts и исходные версии промежуточных отчётов не удаляются ради вместимости. Если новая версия отчёта исправляет предыдущую, хранится обе версии и причина. Сохраняются все фактически созданные snapshots/checkpoints, кроме заранее объявленного чисто воспроизводимого cache; для таких caches перед удалением доказывается наличие полного journal closure, из которого они точно восстанавливаются.

Классификация evidence/cache фиксируется до исполнения в pinned profile. Нынешний mutable `progress.json` не сохраняет историю всех версий: новый adapter обязан append-journal каждую создаваемую progress/status/report версию до overwrite или публиковать её immutable. Периодическое чтение последнего состояния файла не заменяет полный журнал. Operational повторяющиеся записи можно lossless сжимать/дедуплицировать с сохранением их количества, порядка и timestamps.

Полнота не требует держать распакованную копию каждого файла. Она требует доступности каждого исходного byte stream из сохранённого представления и точного декодера. Итоговый percentile, seed, hash или новый replay без сохранённых исходных observations не заменяют эту обязанность. Состояние `PACKED_VERIFIED` допустимо только после проверенного полного roundtrip. Статистика не строится из `PACKED_UNVERIFIED`.

Долговременными считаются данные, включённые в подтверждённый durable commit. При штатной паузе завершить текущий bounded step и сохранить всё вычисленное к этой safe boundary. При внезапном обесточивании гарантируется сохранность подтверждённых результатов; незавершённую детерминированную операцию допускается пересчитать из последнего commit. Сохранение CPU/RAM в момент физического отключения не обещается. В интерфейсе счётчики `committed` и `inFlight` различаются; сохранённым показывается только первое.

### 24.4. Компактный lossless evidence store

Реализовать versioned формат `bb1-evidence-pack-v2` либо зафиксированное эквивалентное имя до первой нормативной кампании. Он состоит из immutable content-addressed objects, ограниченных chunks, dictionaries, полного manifest и индекса. Root manifest перечисляет весь transitive closure, чтобы восстановление не зависело от старого checkout, сети, global cache или потерянной absolute symlink. Exact decoder/source и pinned dependencies либо автономный переносимый decoder входят в доступный пакет; одного `SAME_HOST_PINNED_INSTALLATION` capture недостаточно для offline передачи.

Минимальные поля manifest каждого artifact:

| Поле | Контракт |
|---|---|
| `artifactId`, `logicalPath`, `kind` | Уникальное безопасное имя, назначение и исходное место в логическом дереве |
| `studyId`, `taskId`, `attemptId`, `policyId` | Исходная identity; перенос или pause её не изменяет |
| `representationVersion`, `schemaSha256` | Однозначный способ прочитать канонические records и их порядок |
| `originalLength`, `originalSha256` | Длина и hash исходного нормативного byte stream, зафиксированные при первом исполнении |
| `logicalStreamSha256` | Дополнительная identity содержимого при наличии контейнерного формата; не заменяет original file hash |
| `chunks[]` | Порядок, длина, compressed hash, raw hash, row/byte ranges и codec/dictionary references |
| `decoderSha256`, `closureSha256` | Код и все объекты, необходимые для автономного точного восстановления |
| `recipe`, `residualRefs` | Только квалифицированное обратимое кодирование; все отличающиеся/наблюдённые bytes явно сохранены |
| `verification` | Full-stream roundtrip receipt, command/tool hash, timestamp, source digest и state `PACKED_VERIFIED` |

Потоки пакуются по bounded chunks: целевой размер raw segment 16 MiB, жёсткий предел одного decoded frame 64 MiB. Размеры задаются в profile и проверяются до allocation. Большой файл делится на frames; особые записи больше предела идут по explicitly bounded streaming path, а не вызывают неограниченный buffer. Все uint64/wei и исходные числовые representations сохраняются точно, без потери integer precision или округления timestamp. Декодер проверяет paths, lengths, checksum, ordering, reference cycles, unsupported versions, symlinks и decompression bounds до выдачи данных.

Допустимые оптимизации:

1. Дедупликация одинаковых inputs/schema/runtime/trace fragments по проверенному содержимому. Один corpus может обслуживать несколько fee profiles/arms только при фактической byte identity. Общая ссылка не объединяет различные independent samples.
2. Dictionary encoding повторяющихся eventId/lane/config/field names, типизированные integer columns, delta/varint/RLE и lossless chunk compression. Все значения, порядок, причины и исходная нормативная сериализация восстанавливаются.
3. Synthetic inputs допускается представлять qualified deterministic recipe вместе с pinned генератором, всеми параметрами, точными границами и residual data. До освобождения исходного materialized входа декодер восстанавливает весь исходный поток, а сравнение доказывает одинаковые bytes/length/SHA256. Generator seed без полного decoder closure и проверки конкретного входа недостаточен.
4. Наблюдённые решения, результаты, ошибки, timestamps и live evidence сохраняются как data либо lossless кодируются вместе со всеми фактическими residuals. Нельзя называть повторное исполнение scheduler восстановлением сохранённого evidence: independent scientific replay остаётся отдельной проверкой исходных observations.

Для каждого закрываемого chunk decoder запускается против ещё существующего source, выполняет потоковое byte comparison; для всего artifact дополнительно сверяются length, digest и record count. При создании native compact stream reference encoder формирует canonical bytes в исходной операции; bounded исходный frame сохраняется до прямого сравнения с decoded frame и commit. Full-stream digest фиксируется в порядке первоначального исполнения. Receipt различает прямое byte comparison и дополнительную hash verification, не называет одно другим. Пакет/индекс публикуется через no-clobber + file/directory fsync. Только после durable closure/index commit можно удалить проверенную распакованную копию. Ошибка проверки оставляет source и candidate и блокирует cleanup. Одновременно допускается одна active candidate pack operation; новый retry предварительно учитывает все сохранённые failed candidates и их peak. Не требуется одновременно создавать второй full archive: compaction идёт небольшими segments с заранее зарезервированным peak.

Legacy `.jsonl.gz` receipts хешируют и compressed file bytes. Восстановление только распакованного JSON не удовлетворяет такому hash. При импорте хранить исходный gzip либо доказать восстановление именно его контейнерных bytes. Новый формат вправе заранее определить канонический logical stream, но не переписывает старые result/receipt hashes. Импорт фиксирует original→new mapping, сохраняет источник и attestation.

`extract artifact` и `verify all` читают по bounded streams; извлечение всей кампании в обычные файлы не является штатной операцией на этом профиле. У пользователя должна быть возможность получить любой конкретный исходный artifact или последовательный поток всех artifacts с полным сохранением содержимого. Предварительный расчёт отказывает в extraction, которая превысит свободную подквоту. Default presentation export, который сегодня восстанавливает payload по seed, не считается полным архивом автоматически.

### 24.5. Последовательное выполнение без сокращения исследования

Единица постановки в scientific plan остаётся прежней: группа с exact scenario/content/fee/seed/variant и набором policy configurations. Единица физического исполнения может быть меньше: input segment, один arm, bounded model microbatch, replay segment. Scheduler контроллера исполняет одну вычислительную единицу в каждый момент; normative NFR и live series не совмещаются с compaction/replay нагрузкой. Batch number и имя каталога не входят в independent sample identity.

Цикл одной группы:

1. Проверить immutable plan/runtime/input identities, зависимости и reservations.
2. Подготовить или открыть общий verified corpus потоково; не держать полные копии на каждый arm.
3. Продолжить сохранённый arm с checkpoint либо начать первый неисполненный arm. Evidence и state commit выполняются на bounded safe points.
4. Закрыть arm, сохранить оригинальные streams, выполнить exact pack roundtrip, независимый replay и receipt-result binding. Replay читает source из pack, не пересоздаёт всю кампанию на диске.
5. Проверить все обязательные arms группы, сохранить group receipt. Снять только временные reservations и удалить подтверждённые дубликаты.
6. Обновить immutable completed manifest/control journal, измерить high-water и скорректировать прогноз compact retention. Перейти к следующей группе либо подтвердить PAUSED.

Все 750 training groups и все их 26 configurations проверяются до sealing глобального training release. Последующие 3000 held-out groups используют именно его. Все 1274 research groups сохраняются, включая 49 rows/24 experiment IDs. Совпадающие selected/default arms могут быть aliases только по действующим правилам и с явным равенством configurations/inputs; нельзя объявить различные политики дубликатами ради места. Межгрупповая дедупликация не меняет статистический вес samples.

Training selection использует только объявленные training data; storage pilots не выбирают параметры по held-out quality. `NO_ELIGIBLE_CONFIGURATION`, UNRESOLVED, empty denominators и negative findings сохраняются. Уменьшение seeds, длительности model horizon, числа configurations, B0–B7, faults, ablations или replay не является допустимой оптимизацией хранения.

### 24.6. Preflight, reservations и поведение при нехватке места

Новый preflight возвращает отдельно `logicalOutputEstimateBytes`, `retainedActualBytes`, `retainedCompactForecastBytes`, `nextUnitPeakBytes`, `pendingReplayPeakBytes`, `packTransitionPeakBytes`, `environmentPeakBytes`, `availableQuotaBytes`, `physicalFreeBytes`, `freeInodes`, `estimateIsBound`, `reserveBytes`, `blockers`. Сумма старого raw estimate остаётся справочной и не определяет автоматически начальный диск.

До записи каждого bounded segment контроллер атомарно резервирует максимальный output текущей операции, decoder/pack temporary space, рост control DB/WAL и гарантированное завершение checkpoint. Reservation имеет owner/generation/operationId/expiry policy; освобождение после crash допускается только после reconciliation фактических files/child process. Одни bytes не резервируются одновременно двум writers. Существующий output и candidate pack учитываются оба до verified replacement.

Условие admission для каждого root: `actualNonReserveAllocated + unconsumedReservations + nextOperationWorstCase + fullEmergencyReserve <= hardLimit`, а также достаточно реально свободных blocks/inodes на backing filesystem. `actualNonReserveAllocated` исключает только явно учтённую уже выделенную emergency area; `unconsumedReservations` содержит только ещё не занятый остаток reservation. Переход зарезервированных bytes в actual usage согласованно отражается в accounting, одна записанная часть не считается дважды. При физически preallocated emergency её bytes входят в total high-water, но не прибавляются повторно в первом члене формулы. На уровне операционного планирования новые операции прекращаются до использования emergency: research обычное non-reserve usage максимум 145 GB, environment 45 GB. Emergency используется только для durable сохранения, безопасного завершения и recovery; hard caps 150/50 не превышаются даже тогда.

Worst case задаётся размером bounded writer frame/transaction, а не желаемым коэффициентом сжатия. При невозможности оценить следующий output его сначала делят на меньшую транзакционную единицу. Во время выполнения снимаются показания enforced quota и физических выделений; child stdout/stderr, WAL, deleted-but-open files, temporary files и container logs не остаются за пределами admission учёта. Исполнитель не может молча переопределить `TMPDIR` на другой том.

При угрозе лимита прекратить admission новых units, зафиксировать текущий checkpoint, статус `PAUSED_RESOURCE`, фактические bytes, ожидаемое освобождение только cache и конкретный blocker. Данные не стираются. Допустимо освободить уже проверенную распакованную копию, незадействованный воспроизводимый build cache или принадлежащий завершённому disposable stack ресурс, если его полный обязательный результат уже сохранён и нет UNKNOWN. Список cleanup objects формируется по ownership/closure, не по возрасту или низкой выгоде результата. Автоматический retry при неизменном дефиците запрещён.

Если retained forecast/фактический output не помещается при полном обязательном составе, задача получает `IMPLEMENTATION_BLOCKED_STORAGE`; требуется улучшить обратимое представление или исполнение. Нельзя автоматически увеличить лимит, назначить внешний архив обязательным, удалить неудачные попытки либо назвать частичную кампанию полной. Конечный диск не обеспечивает бесконечное число уникальных аварийных attempts; при исчерпании сохранение уже полученного имеет приоритет над новым запуском.

### 24.7. Durable controller для всего ТЗ

Реализовать контроллер `scripts/stand/control.py` и versioned adapters к существующим CLI. Это планируемый интерфейс, которого нет в проверенном runtime. Использовать текущие Node/Python/SQLite компоненты, не добавлять второй серверный framework. Контроллер должен управлять всем графом G0–G8, включая требующие оператора шаги; JSON checklist сам по себе executor не заменяет.

В `control/stand-state.sqlite` хранить tables или эквивалентные durable records: installations, runtime pins, stages/tasks, attempts, commands/idempotency receipts, checkpoints, objects/references, reservations, gates, incidents и artifact attestations. SQLite работает с `journal_mode=WAL`, `synchronous=FULL` и квалифицированным checkpoint режимом либо с отдельно доказанным не менее сильным режимом; NORMAL/OFF не допускаются. Effective PRAGMA проверяются на каждом writer connection. Создание DB и её parent directory тоже публикуется durable; DB/WAL/SHM учитываются в quota. Public status JSON является производным view и не источником истины. Независимый append-only recovery manifest позволяет сверить DB/index с immutable objects, но не заменяет согласованную backup policy.

Каждая операция имеет `operationId`, `studyId`, task/attempt ID, expected state revision, input pin, exact argv, start/end timestamps, exit status, artifact closure и наблюдённый outcome. Повтор idempotency key возвращает прежний outcome; тот же key с другим содержимым отклоняется. Stage PASS принимается только после проверки output closure и зависимости от того же release/config. Формирование receipt не является имитацией выполненной команды.

Порядок commit bounded unit:

1. Durable reservation/intent с ожидаемой parent generation.
2. Запись segment и state delta во временные owned files.
3. Flush и fsync каждого обязательного file.
4. No-clobber publication content-addressed object и fsync каталога.
5. Одна durable index transaction связывает objects, новое engine state boundary, counters, parent digest и command receipt.
6. Только после commit выдать подтверждение сохранённого progress/`PAUSED_CHECKPOINTED`. ACK принятия pause-команды ранее означает только `PAUSING`, а не завершённое сохранение. Old checkpoint остаётся доступен до доказанной полноты нового closure.

Crash до index commit оставляет uncommitted candidate/orphan. Его либо идемпотентно adopt по исходному intent/hash/generation, либо сохраняют forensic; имя файла не доказывает PASS. Crash после commit не допускает повторной записи тех же sequence/units. Process owner проверяется по OS lock, start identity и generation, PID сам по себе недостаточен. Второй writer отвергается. Возобновление не убивает посторонние процессы и не удаляет lockfile для принудительного захвата.

States execution: `CREATED`, `READY`, `RUNNING`, `PAUSING`, `PAUSED_CHECKPOINTED`, `PAUSED_RESOURCE`, `WAITING_INPUT`, `RESUMING`, `VERIFYING`, `COMPLETED`, `FAILED`, `BLOCKED`, `CORRUPTED`. Gate outcomes остаются `NOT_RUN/PASS/FAIL/BLOCKED`. `PAUSED_CHECKPOINTED` содержит verified checkpoint ID; `PAUSED_RESOURCE` дополнительно указывает его наличие или `lastCommittedCheckpoint` после аварии. `COMPLETED` controller означает выполнение графа с документированными outcomes, но итоговый ACCEPT по-прежнему требует все обязательные PASS и reviewer. При обязательном FAIL/BLOCKED общий R1 не получает ACCEPT.

### 24.8. Полная контрольная точка симуляции

Checkpoint обязан содержать или однозначно восстанавливать из immutable delta journal:

| Область | Сохраняемые данные |
|---|---|
| Identity | Study/plan/runtime/analysis/format/config hashes, task/arm/attempt, input corpus, training release, parent checkpoint, fencing generation |
| Clock/generator | Phase, точное modelTime, RNG state, arrival index/pending generator, trace indices, calendar heap и tie-break ordering, lane heads/previous signed event |
| Admission/queue | Все eligible/pending entries и payload references, retries/acceptedAt/deadlines, tokens/counters, producer/lane caps |
| Scheduler | DRR round/cursor/deficits/lastCreditedRound, EDF summaries, normal reserve, predictor EWMA/history, wake decisions, immutable policy/config |
| Sender/cost | Nonce family, intents/signatures, pending/included/finalized/orphan states, reservations/debits/compensations, balance/budget и exact integer costs |
| Delivery/model | Modeled reader/consumer state, backlog/gaps/conflicts, occurrence/finality and fault progression |
| Output | Exact stream offsets/row counts, committed chunk hashes, hash-chain heads, result accumulators и сохранённые промежуточные outputs |
| Control | Pause intent, last command receipt, resume generation, last durable revision и owned subprocess identifiers |

Необходимость другого state поля устанавливается аудитом mutating fields engine; пропущенное поле является дефектом даже при проходящем простом примере. Допустим periodic snapshot плюс полный deterministic delta log, но visible progress подтверждается только после fsync соответствующей delta. Snapshot не создаёт вторую копию всех предыдущих chunks; используются immutable references. Checkpoint coverage тестируется по всем configuration/variant branches.

Штатная pause не вызывает `engine.stop()`, не выставляет старый `STOPPED`, не запускает drain, не добавляет censoring и не меняет horizon. Model time замораживается на committed boundary. После resume продолжается следующий uncommitted step; время выключенного компьютера не прибавляется к модельной задержке. Operational wall-clock timestamps/pause history сохраняются отдельно и могут отличаться от uninterrupted run. Canonical scientific input/decision/event/result digests и costs обязаны совпадать.

Safe boundary должна быть достижима в штатной исправной среде не позднее 60 s после pause request. Microbatch одновременно ограничен bounded commit bytes и достижением compute safe point не позднее 10 s в квалифицированной исправной среде; длительное вычисление делится на возобновляемые фазы. Время I/O/fsync отдельно измеряется и включается в общий срок. Нельзя подтвердить PAUSED раньше завершения fsync. Если диск/процесс не отвечает, статус остаётся PAUSING/BLOCKED с последним durable checkpoint и причиной; автоматическое заявление «всё сохранено» запрещено. Повторные паузы не создают новую scientific attempt и не умножают полный corpus.

### 24.9. Паузы на остальных этапах и границы реального времени

| Этап | Нормальная пауза | После crash или немедленной остановки |
|---|---|---|
| Bootstrap/download/build | Между проверенными chunks/атомарными steps; сохранить source/toolchain pins | Проверить сохранённые hashes и закончить недостающий output; не переустанавливать всё и не очищать проект |
| Migration/bootstrap owner | После текущей transaction и проверки receipt/ledger | Сверить migration/account state; UNKNOWN разрешить чтением, не новым owner или reset БД |
| Functional/browser/security tests | После test case либо остановить текущий attempt с полным log | Завершённые квалифицированные cases сохраняются; interrupted case повторяется явно и отдельно |
| Simulation | Freeze exact model time и checkpoint §24.8 | Replay committed deltas и продолжить ту же attempt; uncommitted deterministic tail можно пересчитать |
| Pack/replay/report/export | На закрытом verified chunk/part; сохраняется exact stream cursor | Проверить готовые части и продолжить недостающую; не создавать дубликат полной кампании |
| Training selection | После полного verified cell/immutable global seal | Повторить вычисление по тем же training inputs; никакого held-out до целого seal |
| Live EL/CL arm | `after-unit` заканчивает исходное 2520 s окно; `checkpoint` останавливает новые действия и сохраняет partial attempt | Original start/horizon неизменны, reconcile signed/UNKNOWN; missed inputs/faults остаются unqualified. Нормативный arm при необходимости повторить новым attempt из соответствующего pristine snapshot |
| Reference NFR | `after-unit` заканчивает текущее непрерывное 600 s измерение; между measurements можно выключить компьютер | Частичные timings сохранены; две части по 300 s не склеиваются в normative PASS |
| Public testnet/sender | Прекратить новые submissions, сохранить signed intent и последнее reconciliation | Использовать прежние bytes/nonce/idempotency; наличие квоты не разрешает повторное расходование с новым key |
| Backup/restore | Safe boundary штатного backup manifest; закрытый source/target и ownership | Незавершённый restore не READY; проверить journal/backup и продолжить supported phase либо повторить её отдельно |
| Review/handover | Сохранить ожидаемые inputs/подписи как WAITING_INPUT | Возобновить после фактического внешнего ответа; не подделывать reviewer/CI/acceptance |

Оператор выбирает `checkpoint` для остановки сейчас на безопасной границе либо `after-unit`, чтобы не прервать измерительное окно. В status видны текущий режим, stage, remaining wall-window и ожидаемая safe boundary. Реальные часы Ethereum/NFR не приостанавливаются при выключении машины. Научная валидность пропущенного окна не восстанавливается переименованием timestamp.

Для каждого нового live arm использовать один соответствующий pristine snapshot и один active stack. После окончания сохранить весь требуемый raw/private evidence, manifests, receipts, diagnostics и DB/archive material, нужный для независимой проверки и resume; подтвердить closure и отсутствие неразрешённого sender. Только затем допустимо удалить именно этот owned disposable active stack и создать следующий. Нельзя удалять ещё нужную единственную копию raw chain/archive evidence или просто сбросить unresolved nonce. A7/W7 topology включает все необходимые nodes в том же 50 GB лимите и отдельно проходит pilot.

### 24.10. Запуск с нуля до итогового результата

Работа состоит из двух фаз. Сначала разработчик реализует LS-37–41, существующие стендовые пробелы, qualified drivers и pilot инструменты; LS-42 доказывает предварительную вместимость и сохранность. Затем оператор на окончательном release выполняет чистый полный цикл. Документирование ещё несуществующего controller не закрывает первую фазу. Qualification data разработки сохраняются со своим provenance и учитываются, если находятся на той же машине. Нормативный запуск не наследует их PASS автоматически.

**Шаг 0. Подготовить исходники и рабочий диск.** Получить переданный Git bundle/репозиторий по его verified checksums, создать чистый checkout нужного `RELEASE_COMMIT` внутри `ENV_ROOT/releases/`. Установить минимальные OS prerequisites; записать их версии и места хранения. Не выполнять `make start` над рабочей установкой пользователя ради чистого стенда. Подготовить два изолированных storage targets с указанными квотами. Существующие user data не трогать. Если диска физически меньше доступного проектного объёма, preflight показывает фактическую доступность; резерв не считается виртуальным свободным местом.

**Шаг 1. Заполнить профиль.** Скопировать `LOCAL_STAND_PROFILE_150GB.json`, проверить реальные absolute roots, filesystem quota backend и storage-map, задать новый RUN_LABEL, owner и release pin. Указать необходимые существующие secret file paths, installation config, allowed network scope и фактический budget в закрытом installation record. Пароли/keys не попадают в profile/evidence. Пустые обязательные поля, unresolved placeholders и неподтверждённая quota capability блокируют запуск до записи рабочих данных.

**Шаг 2. Создать журнал установки.** Controller `init` валидирует профиль и commit, создаёт protected roots/control DB с exclusive ownership, фиксирует immutable копию профиля/план LS-01–43 и возвращает точный `statePath`. Повтор с тем же RUN_LABEL и теми же pins возвращает существующую installation identity; другие pins с тем же label дают conflict. `init` не удаляет старое состояние. Подхват имеющейся установки выполняется `resume`, а не повторным fresh bootstrap.

**Шаг 3. Проверить готовность.** Controller `preflight` проверяет code/capability inventory, оба budget, path ownership, allowed endpoints, toolchain/dependency availability, inputs/dependencies и порядок stages. Отсутствие testnet budget/reviewer явно отображается в соответствующем `WAITING_INPUT`; доступные независимые этапы могут продолжаться, если это не нарушает их prerequisites. Preflight не отправляет transactions, не очищает БД и не скачивает неограниченный cache.

**Шаг 4. Выполнить базовую установку.** Pinned toolchain и оба frozen lockfile, build, doctor/config validation, protocol/unit/integration/browser tests выполняются по разделам 5–9. Скачивания/сборки сохраняют complete receipts и возобновляемые проверенные части. Нельзя повторно использовать незавершённый `dist` как готовый build. Для Make/legacy CLI controller передаёт явный profile/state directory, сохраняющий durable данные.

**Шаг 5. Выполнить приложение и базовую приёмку.** Migrations, первый owner, users/grants, local CRUD/publish, shared cloud, UI, реальные BLOB/CALLDATA, gap/conflict/recovery проходят по исходным assertions. Каждая завершённая задача закрывается durable receipt. При требуемом UI вводе controller ставит WAITING_INPUT с точным действием и безопасной ссылкой на шаг, сохраняет остальные outputs; reboot не вызывает повторную регистрацию owner.

**Шаг 6. Выполнить сбои, security, DR и G6.** A7 driver и real EL/CL, archive/checkpoints, restore, observability/alerts, qualified images/source scan, reference-host performance запускаются последовательно по §§11–15. Измерительные окна защищены от конкурирующих тяжёлых операций. Actual service stack/backup/restore peak измеряется в пределах 50 GB. При смене source/images/controller повторяет затронутые gates новой версией candidate, сохраняя прежние outcomes.

**Шаг 7. Зафиксировать и откалибровать исследование.** После implementation/capacity qualification создать автономный pinned research runtime и новый execution/storage plan (LS-25). Проверить frozen SHA256SUMS, весь состав 5024 groups, source labels и dependencies. Выполнить gas calibration LS-28 по §18.1 до основной simulation LS-26: `LS-25 → LS-28 → LS-26`. Если калибровка потребовала изменения модели/runtime, создать новый candidate и заново выполнить LS-25/затронутую qualification на окончательных pins; результаты старого плана не переносить автоматически. Сохранить план ресурсов/pilot forecast до начала основной матрицы. На этом шаге нельзя уменьшать матрицу для получения READY.

**Шаг 8. Выполнить simulation частями.** Training → immutable global selection → held-out → полный research matrix. На каждой единице действует цикл §24.5. Оператор может поставить паузу в любой день и позже продолжить ту же scientific attempt с checkpoint. Частичная campaign имеет отчёт coverage, но не полный PASS. Все результаты, включая UNRESOLVED и проигрыш метода, сохраняются.

**Шаг 9. Выполнить реальные серии и testnet.** Подготовить один нужный disposable EL/CL stack, последовательно выполнить 144 arms с original clocks/fault schedule и full evidence, сохраняя results между arms. Применяется ранее qualified gas calibration; при изменении fork/images её повторяют с соответствующей versioned series. Выполнить testnet combinations только в разрешённом scope/budget. Пауза между arms не требует удерживать все прежние стеки. Пауза внутри arm сохраняет его как interrupted/unqualified при нарушении окна, новый qualifying attempt создаётся явно.

**Шаг 10. Проверить и проанализировать.** Потоково проверить все pack closures и per-artifact roundtrip, receipt-result binding, training chronology, completeness, frozen hashes, independent replay и полную статистику. Report строится из verified originals. Экономические выводы не меняются из-за хранения частями. Обязателен consistency check original→decoded→analysis на каждом типе артефакта.

**Шаг 11. Завершить release/handover.** Другой исполнитель получает полное self-contained evidence, воспроизводит требуемые серии/установку, выполняет review. Controller собирает pack catalogue/части, manifests/checksums, итоговую матрицу и history. LS-43 подтверждает оба high-water лимита и сохранность всего цикла, включая результаты остановок. Весь итоговый pack не дублируется отдельным таким же ZIP на рабочем диске: возможны streaming передача или bounded parts с общей closure. Общий ACCEPT определяется §§20–23 и действительными решениями reviewer.

### 24.11. Контракт команд, остановки, перезагрузки и продолжения

Следующий блок описывает **интерфейс, который требуется реализовать и протестировать**. Файла `scripts/stand/control.py` и соответствующих Make targets нет в исходном runtime этой редакции. До LS-39/41 не выполнять эти примеры и не заменять их произвольными legacy commands. Обязательная поставка реализации включает `--help`, JSON status и ошибки для всех перечисленных действий.

Пример после реализации, из чистого checkout окончательного release:

```bash
python3 scripts/stand/control.py init \
  --profile /srv/blobbus-runtime/config/stand-150gb.json \
  --release-commit "$RELEASE_COMMIT" --run-label r1-150gb-01

python3 scripts/stand/control.py preflight \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite

python3 scripts/stand/control.py run \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite
```

RUN_LABEL и state path берутся из `init`; приведённый label является примером. Контроллер запускает только разрешённые scope/dependencies, поддерживает `--max-units` и `--max-wall-seconds` как лимит рабочей сессии, не как сокращение scientific plan. До возврата команды run с paused/blocked status все подтверждённые outputs доступны из durable state.

```bash
python3 scripts/stand/control.py status \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite --json

python3 scripts/stand/control.py pause \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --mode checkpoint --idempotency-key pause-001

python3 scripts/stand/control.py resume \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite
```

`pause` сначала durable записывает request и возвращает его operation receipt; `status` различает `PAUSING` и окончательное `PAUSED_CHECKPOINTED`. Для ожидания подтверждённой остановки предусмотреть `pause --wait-seconds 60`: timeout означает ещё не завершённую паузу, не потерю command identity и не принудительное удаление состояния. Выключать машину штатно рекомендуется после `PAUSED_CHECKPOINTED`, stopped owned workers и synced state. Идемпотентный повтор той же команды возвращает исходную request/updated outcome.

Для завершения текущего live/NFR окна:

```bash
python3 scripts/stand/control.py pause \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --mode after-unit --idempotency-key pause-002
```

`after-unit` не запускает следующую единицу; показывает ожидаемую оставшуюся длительность окна. `checkpoint` останавливает live работу на безопасной операционной границе, сохраняет partial attempt и предупреждает, если нормативное измерение понадобится повторить. Signal SIGINT/SIGTERM трактуется как `checkpoint`; повторный сигнал может ускорить прекращение процесса, но не удаляет durable state и не создаёт PAUSED ACK до сохранения. Отдельная terminal cancel закрывает attempt как interrupted, а не превращается в resumable simulation pause.

После включения компьютера оператор выполняет ту же `status`, затем `resume`. Controller сам находит последний confirmed stage/attempt/checkpoint, проверяет hashes/quota/ownership, восстанавливает committed state и продолжает следующий незавершённый step. Не требуется помнить, на какой группе остановились, запускать `make start`, редактировать status.json или вручную переносить directories.

Если прервано непрерывное live/NFR измерение, обычный resume сначала выполняет reconciliation и возвращает `WAITING_INPUT` с сохранённой interrupted attempt и планом повтора. Явная команда `resume --retry-interrupted` разрешает только перечисленные повторяемые interrupted units в исходном scope/budget, сохраняя старые attempts. Она не пересоздаёт весь стенд, не меняет funded scope и не ретраит завершённые transactions с новым nonce. Для ordinary simulation checkpoint этот flag не нужен.

Полная локальная проверка и упаковка:

```bash
python3 scripts/stand/control.py verify \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite --all --offline

python3 scripts/stand/control.py export \
  --state /srv/blobbus-study/r1-150gb-01/control/stand-state.sqlite \
  --format evidence-pack-v2 \
  --parts-dir /srv/blobbus-study/r1-150gb-01/staging/export
```

Offline verify проверяет сохранённые artifacts/closure/replay доступного frozen simulation и integrity receipt; он не выдаёт новый live network PASS без сети. Export использует уже sealed objects либо ограниченные parts и сохраняет cursor/manifest; preflight отказывает в создании избыточной копии. Bounded parts остаются под той же квотой; принятые receiver acknowledgements не разрешают удалить sole local canonical evidence в основном local-only профиле.

Обязательные Make wrappers: `stand-init`, `stand-preflight`, `stand-run`, `stand-status`, `stand-pause`, `stand-resume`, `stand-verify`, `stand-export`. Они вызывают один и тот же controller с `STAND_PROFILE`, `STAND_STATE`, `RELEASE_COMMIT`, `RUN_LABEL`, `PAUSE_MODE`; не имеют отдельной логики state reset. Init остаётся exclusive даже при `make -j`. Ordinary `make start`/`make down` не подменяют эти команды.

Status обязан показывать: installation/release identity, текущую задачу/arm/attempt, committed units/полный plan, незавершённые dependencies, последнюю durable запись/checkpoint, режим и границу pause, retained/active/replay/staging/total bytes и оба hard caps, свободные bytes/inodes, forecast/estimateIsBound, число preserved failures, nextAction и точную reason блокировки. Время завершения показывается только как обновляемая оценка по измеренному темпу; отсутствие оценки явно допустимо.

### 24.12. Совместимость с предыдущими кампаниями и смена версии

Legacy campaigns остаются read-only относительно их original identity. Новый storage/controller формат и checkpoint runtime фиксируются отдельной версией. Frozen scientific inputs `SPEC_BASELINE.md`, главы 05/13/19/20, design/workloads/protocol/SHA256SUMS не переписываются ради смены формата. Политики и метрики сохраняют семантику; изменение engine/analysis создаёт новый release/runtime snapshot и plan.

| Legacy объект | Разрешённое действие | Что запрещено |
|---|---|---|
| COMPLETED и valid original receipt | Byte-verified read-only import с исходной identity и full lossless packing | Объявить выполненной строкой новой версии без отдельной проверенной compatibility/adoption policy |
| STOPPED/stop.json/result | Сохранить весь stopped attempt, censoring, исходные bytes и stop reason | Переименовать в PAUSED, удалить stop marker и продолжить генерацию старого state |
| result без receipt | Сохранить bytes, выполнить независимую проверку original runtime, добавить provenance receipt | Считать PASS по имени файла или подписать результат другим analysis без новой версии |
| Partial journal/no result | Сохранить доступный tail и inventory, пометить interrupted/failed | Дописать неизвестное engine state или очистить старую попытку |
| Unknown format/checkpoint | Read-only inventory, `BLOCKED_UNSUPPORTED_STATE` | Угадать schema и переписать файл ради resume |

Импорт может быть остановлен/продолжен на verified member boundary. До запуска оцениваются source+destination+staging peak и remaining quota. Старые ZIP/bundle не распаковываются целиком ради импорта. Если пользователь хранит исторические архивы в тех же project-owned roots, их объём входит в учёт. Новая нормативная установка не обязана бесконечно дублировать все уже переданные старые release archives; необходимая version/provenance сохраняется в компактном closure. Любая операция с существующими единственными пользовательскими файлами требует конкретного scope; запрета на lost evidence это не отменяет.

После runtime/analysis change старую campaign нельзя продолжить новым engine. После чисто физической перепаковки тем же logical format допускается новый storage manifest generation с сохранением всех original bytes/digests; decoder upgrade проходит roundtrip квалификацию до use, а scientific receipts не меняются. Решение о storage-only compatibility фиксируется отдельно, не предполагается по названию commit. Старые decoder objects сохраняются для существующих packs.

### 24.13. Реализация: компоненты, интерфейсы и порядок

| Компонент | Обязательное изменение | Проверяемый результат |
|---|---|---|
| `campaign_plan.py` | Разделить logical estimate, compact retention forecast и bounded working peak; versioned storage/execution identity | Те же 5024 groups и configs, понятный preflight без требования всех raw files одновременно |
| `campaign.py` | Rolling execution, reservations, durable pause/resume, artifact resolver и stream replay | --max-units ограничивает сессию, state сохраняется; старый retry не выдаётся за checkpoint |
| `core-journal.ts`, `core-run.ts`, replay/stop и research variants | Durable chunks/state deltas, полная serialization engine, нет stop/censoring при pause | Scientific outputs continuous и resumed совпадают; все fields checkpoint покрыты |
| Evidence store/codec | Content-addressed closure, exact lossless encoder/decoder, verified cleanup, recovery pending packs | Любой artifact восстанавливается полностью offline в bounds |
| `campaign_analysis.py`, `select_training.py`, `paired.py` | Authenticated streaming views и bounded aggregation/replay | Training sealing, coverage, cost/empty-cohort guards и result digest binding сохраняются |
| `capture_runtime.py`/release inventory | Автономный decoder/toolchain closure вместо зависимости от внешней same-host symlink | Clean offline unpack/replay, подтверждённые pins |
| `scripts/stand/control.py` | Полный stage DAG, state DB, operations journal, reconciliation и CLI §24.11 | Cold start, pause/reboot/resume, следующий actionable stage без reset |
| Ops/infra/Make adapters | Явные owned paths, controlled cleanup, scoped Docker/Kurtosis/native storage, wrapper targets | Ни одного unaccounted writer; child process lifecycle сохраняет evidence |
| Network/NFR/release adapters | Timed-attempt semantics, state persistence и peak storage accounting | Interrupted tests не превращаются в PASS, snapshot restore корректен |

Начинать с инвентаризации durable fields и формата, затем storage/roundtrip/quotas, checkpoint controller, readers/analysis, fault tests, resource pilots, полный запуск. Зафиксировать описание migration/compatibility и schema до длительных runs. Все code changes сопровождаются узкими meaningful tests, затем нужной интеграционной квалификацией. Не добавлять mock PASS и не отключать safety thresholds ради resource gate.

Особо адаптировать существующие пути: `infra/m0/run.sh` имеет cleanup trap, а `prepare-devnet.mts` использует temporary directory; они не становятся resumable сами по себе. Артефакты и ownership перед cleanup передаются controller. `release:prepare` создаёт temporary checkout/build/staging, поэтому учитывается их одновременный peak. Текущие PostgreSQL tests, browser downloads и security tools получают контролируемые tmp/cache paths. При resume после долгой паузы свежесть Trivy DB и иных временных qualifications проверяется заново: новый scan сохраняется отдельной попыткой, старый не стирается. Валидность прежнего functional result и срок годности security observation оцениваются раздельно.

### 24.14. Квалификация вместимости до полного старта

LS-42 проверяет, что конкретная реализация имеет обоснованный шанс завершить полный план в лимите. Это обязательный engineering gate, а не доказательство заранее неизвестного полного объёма. Pilot plan публикуется до исполнения, содержит exact scenarios/seeds/configurations, измеряемые storage/CPU/RAM параметры и правила прогнозирования. Выбор пилотов по выгодной полученной статистике запрещён; quality metrics held-out не используются для настройки codec или policy.

Набор включает полный horizon и тяжёлые классы: W2-100-8192 для обоих content variants, W3 burst, тяжёлые W4/W5 и fairness, полный training grid 26 configurations хотя бы для тяжёлого представителя каждой существенно отличающейся структуры данных, synthetic selected aliases и distinct selected/default paths, W6 duplicates/conflicts/invalid/gaps, W7 fault/control observations, W8 preloaded boundaries. Идентификаторы берутся из frozen manifest. Для capacity используются training seeds или отдельно объявленные diagnostic seeds; эти pilots не становятся нормативными held-out samples.

Default/selected/alias shapes до полного training seal проверяются только в отдельном diagnostic namespace с заранее заданным synthetic selection fixture. Scientific held-out seeds 2001–2020 и их quality outcomes не открываются для обхода chronology. Реальные training результаты пилота можно зачесть в будущую кампанию только при отдельно квалифицированном byte-identical adoption с теми же runtime/task/pins; по умолчанию pilot и normative study раздельны.

Проверить также bootstrap/install/build peak, pinned image pulling/build, single live topology с reorg nodes, longest intended live window, PostgreSQL WAL, archive capture, source+target restore, release packaging и browser/security cache. Приходится измерять худший одновременный набор, а не сумму всех установленных инструментов на бумаге. Если image/storage layout нельзя уместить в 50 GB, LS-42 не получает PASS, даже если simulation занимает мало места.

Обязательные измерения: raw/logical/physical bytes по artifact type, compressed ratio, full dictionary/manifest/decoder size, closed retention bytes, active/replay/pack high-water, metadata/WAL overhead, performance encode/decode, total wall time/RSS, quota/inode consumption и аварийные leftovers. Замеры выполняются под настоящими hard quotas. Выбранные cases прерываются и возобновляются многократно, включая pack/replay. Every source stream проходит exact roundtrip.

Forecast строится по полному immutable plan с раздельными классовыми коэффициентами, количеством arms/default aliases, failures/qualification evidence и всеми индексами. Применяется явно показанный инженерный запас: базовый compact retention forecast умножается на 1.25 и должен укладываться в retained budget 90 GB начального профиля. Результат с запасом остаётся оценкой `estimateIsBound=false`, если строгая bound не доказана. Запас нельзя считать статистическим confidence interval. Peak каждой рабочей операции должен укладываться в свою reservation/subquota. Старая largest replay estimate 14.16 GB не доказывает предел 15 GB; streaming обеспечивает настоящий bounded peak.

На каждой завершённой группе forecast обновляется; внезапный рост вызывает паузу до переполнения. При ошибке прогноза сохраняются данные и diagnosis, реализация дорабатывается по §24.17. Успех LS-42 означает только readiness к полному запуску, а не финальный G7/LOCAL_150GB PASS. Финальный объём и отсутствие hidden spill подтверждает LS-43 после полного цикла.

### 24.15. Проверки остановки, аварий и сохранности

Все cases выполняются с наблюдаемыми fault boundaries. Один SIGKILL не доказывает устойчивость к потере питания: отдельно инъецировать потерю unsynced writes в подходящем controlled filesystem harness либо выполнить честно документированный power-loss drill. Непроведённая часть остаётся NOT_RUN/BLOCKED. `C_n` обозначает последний подтверждённый checkpoint; `S_n` immutable segment; `I_n` durable index transaction.

| Case | Точка воздействия | Обязательный результат |
|---|---|---|
| RS-01 | До reservation следующего microbatch | C_n сохраняется, committed counters не опережают journal |
| RS-02 | Reservation есть, output ещё не записан | Reconcile ownership, вернуть reservation, не создать completed unit |
| RS-03 | Partial segment до fsync | C_n сохранён; survived tail forensic, uncommitted microstep повторяется |
| RS-04 | File fsync до publication | Проверенный temp adopt по исходному intent либо сохранить orphan; нет второго commit |
| RS-05 | Publication до directory fsync | Новое имя не считается durable progress; безопасный reconciliation |
| RS-06 | Directory fsync до I_n | Durable orphan не становится PASS без parent/intent/generation/hash проверки |
| RS-07 | Во время SQLite/WAL commit | Восстановлен либо старый, либо полный новый index; нет частичного state/evidence binding |
| RS-08 | Index committed, ответ потерян | Повтор получает тот же receipt; все acknowledged units сохранены, без duplicate execution |
| RS-09 | После подтверждённой PAUSED | Reboot сохраняет closure, modelTime, run/attempt identity и каждый confirmed record |
| RS-10 | Pause/finish race | Один serializable outcome: COMPLETED или resumable PAUSED, не конфликтующие финальные states |
| RS-11 | Создание checkpoint до pointer swap | Старый snapshot+delta восстанавливают всё confirmed progress |
| RS-12 | Pointer swap до cleanup старого cache | Новый checkpoint durable; обе копии входят в peak, unique evidence не удаляется |
| RS-13 | Во время compaction | Source сохраняется; resume дописывает только недостающие bounded parts |
| RS-14 | Pack fsync до roundtrip | Candidate остаётся UNVERIFIED, sole source не удалён |
| RS-15 | Roundtrip прошёл, closure ещё не committed | Idempotent publication с сохранением source; нет false verified reference |
| RS-16 | Удаление verified redundant working copy | Все original digests восстанавливаются из closure без старого каталога |
| RS-17 | Extraction/replay/export interrupted | Immutable original не изменён; проверенные части переиспользуются, whole-study unpack не возникает |
| RS-18 | Missing/corrupt dictionary/decoder/chunk | Fail closed CORRUPTED/BLOCKED_DECODER, без молчаливого генераторного ремонта данных |
| RS-19 | ENOSPC/inode limit при checkpoint/pack/WAL | Hard cap не превышен; C_n сохранён, emergency/resume diagnosis корректны, unique data не чистятся |
| RS-20 | Второй writer, stale PID, inherited child | First writer защищён fencing, чужой process не убит, ownership не угадывается по PID |
| RS-21 | Подменён plan/runtime/config/analysis | Resume отказывает до mutation, прежняя campaign полностью сохранена |
| RS-22 | Crash во время global training seal | Все training originals сохранены; held-out заблокирован до целого byte-consistent seal |
| RS-23 | Live signed intent до/после HTTP reply | Reconcile original signed bytes/nonce, без повторного расхода из-за нового key |
| RS-24 | Fault window прошёл во время паузы | MISSED/incomplete сохранён; окно не сдвинуто, qualifying retry имеет новый attempt |
| RS-25 | NFR прерван внутри 600 s | Все partial samples доступны; никакого склеенного PASS, новый contiguous run отдельно |
| RS-26 | Перезагрузка после G0–G5 перед G6 | Одна resume command проверяет receipts и продолжает следующий этап без destructive setup |

Дополнительно выполнить continuous versus paused/resumed сравнение для генерации, admission, WAIT, DRR progress-only, nonce reservation, inclusion/finality, budget starvation, faults, drain и terminal publication. Canonical scientific hashes, costs и conservation counts должны совпасть. Повторить минимум 100 обычных пауз на диагностической полной по ветвям программе: retained рост обязан состоять из новых control/checkpoint data, без 100 копий cohort или уже подтверждённых journals. Это проверка реализации, не замена полной матрицы.

Security/negative cases: oversized frame, malicious dictionary reference, path traversal, symlink escape, undeclared output path, changed schema, integer overflow, wrong result digest, corrupt compressed tail, extra/missing member, interrupted manifest commit. Проверить отсутствие mutation до отказа. Для quota qualification сделать burst child output и одновременное завершение нескольких технических streams, не только одиночную маленькую запись.

Каждый case сохраняет exact injection point, tooling hash, pins, expected durable frontier, pre/post counters, recovered state hash, original/decoded digests, high-water mark и actual outcome. Expected negative outcomes не стираются; PASS означает верную реакцию, а не отсутствие ошибки в процессе.

### 24.16. Итоговые критерии LOCAL_150GB

Для зачёта нового профиля одновременно необходимы:

1. Полный обязательный состав исходного ТЗ, 5024 simulation groups, обязательные arms/configurations/seeds/variants, live/testnet/calibration и отдельные G0–G8/A1–A14 завершены по своим условиям; ни один набор не уменьшен ради объёма.
2. Research high-water ≤150000000000 bytes и environment high-water ≤50000000000 bytes на всём наблюдаемом цикле, включая initialization, full retention, faults, packing, resume, replay, restore и финальный export. Enforced quota receipts и непрерывный accounting не имеют unexplained gaps.
3. Нет обязательного внешнего spill, чужого mount или неучтённого cache. Все dependencies decoder и все unique original evidence доступны локально; отсутствие сетевого доступа не мешает чтению и integrity verification сохранённых данных.
4. Every original artifact/stream имеет exact digest/length, полный проверенный decoder closure, roundtrip receipt и читаемый статус. Unqualified metadata/aggregates не выдаются за исходные наблюдения.
5. Пользователь штатно останавливал процесс и выключал машину; resume продолжил сохранённый этап. Все confirmed results и failed/interrupted attempts доступны, simulation не изменила horizon/метрики, live/NFR не получили ложную квалификацию.
6. Все RS-01–26 и остальные негативные проверки выполнены либо имеют конкретный обязательный blocker; при blocker итоговый capability PASS не присваивается.
7. Пакет/части полностью проверены независимым reader, hashes и logical paths разрешаются, reviewer получил complete evidence и воспроизвёл требуемые серии без распаковки всей raw кампании.

Итоговые artifacts: `storage-map.json`, immutable `stand-profile.json`, controller journal/backup, runtime/decoder inventories, `capacity-pilot-plan.json`, `capacity-pilot-report.json`, versioned forecast history, quota/high-water trace, checkpoint/pause/reboot reports, RS case receipts, complete pack manifests/objects/index, original→decoded attestations, full task/gate matrix, known limitations и signed acceptance. Типы файлов условные до фиксации schema, их обязательное содержание неизменно.

Final evidence archive может состоять из numbered parts и общего root manifest; filename одного ZIP не является требованием полноты. Сборка частей не должна удваивать retained store. Partial package открывается как partial и содержит coverage, но не получает `FULL_STUDY`. Сверять архив после закрытия, не по хешам ещё растущих файлов.

### 24.17. Что делать, если объём или восстановление не проходят

При storage/roundtrip/checkpoint failure остановить новый admission и сохранить весь подтверждённый результат. Зафиксировать type/bytes/actual peak, failing artifact и код. Запустить read-only integrity inventory, определить самый ранний valid checkpoint и неизвестные операции. Не удалять originals и не менять completion matrix, чтобы «освободить место».

Допустимые исправления: уменьшить размер физической партии/segment; потоково выполнять дорогой replay; убрать доказанные дубликаты; улучшить обратимый codec/dictionary layout; разнести service/replay/build по времени; убрать ненужный воспроизводимый cache; исправить ошибочный reservation/accounting. Изменения содержимого результата, потеря полей или снижение experiment coverage недопустимы. Смена только codec проходит §24.12; engine/analysis fix требует нового candidate/study identity с сохранением предыдущей.

Если полное содержание при выбранном format/реализации не вмещается, это незавершённая задача реализации, а не ресурсная обязанность владельца купить 10 TB. Представить measured gap и конкретную следующую оптимизацию. Внешний archive mode возможен только отдельным явно выбранным вариантом; его результат маркируется иначе и не закрывает требование `LOCAL_150GB`. Ресурсная пауза сохраняет всё уже полученное, но не объявляет полную кампанию выполненной.

### 24.18. Задачи реализации и проверка этого документа

| ID | Объём | Что закрывает |
|---|---|---|
| LS-37 | Storage inventory, hard quotas, path ownership и budgets | Никаких скрытых дополнительных путей/объёмов |
| LS-38 | Lossless store, self-contained decoder, exact closure/roundtrip и совместимость | Полное сохранение в компактном виде |
| LS-39 | Durable controller, state/commands, simulation checkpoint и полный stage resume | Старт с нуля, пауза, reboot, продолжение |
| LS-40 | Streaming analysis/replay/export и training seal | Работа без полной распаковки и сохранение научных правил |
| LS-41 | Failure/ENOSPC/powerloss/pause/ownership тесты | Доказанная сохранность confirmed progress и честные interrupted outcomes |
| LS-42 | Заранее объявленные capacity pilots и полный compact forecast | Разрешение на основной полный запуск в заданных пределах |
| LS-43 | Полный фактический cycle/storage/continuity audit | Итоговый LOCAL_150GB PASS только по измеренному исполнению |

Точные зависимости и expected artifacts заданы в JSON checklist. LS-25 и последующие нормативные исследования зависят от LS-42. LS-43 проверяет весь предшествующий выполненный цикл и готовность evidence до финального решения, сохраняя LS-36 как ожидающую review; не требует собственную будущую подпись. Итоговое подписание LS-36 зависит от LS-43 и добавляет финальный bounded manifest/signature receipt с подтверждением обоих high-water marks; место для этого append заранее зарезервировано. Все новые задачи имеют начальный NOT_RUN; новый документ не изменяет historical outcomes. Объём сопоставлен с REQ-BENCH-004–008, BB-062/063/065/068/069 и исходными operational durability/security требованиями; ID исходных REQ/T не переиспользуются.

При передаче этой редакции проверить: суммы decimal budgets, DAG всех 43 задач, отсутствие старого требования 12 TiB как актуального, все новые CLI явно planned, source/frozen inputs неизменны, существующий full ТЗ пересобран, AGENTS соответствует новому профилю, standalone и архивные копии совпадают. Проверки документа не выдаются за исполненные storage/pause capability tests. Законченная поставка этой задачи есть согласованное ТЗ для разработки и оператора; implementation/qualified run остаются отдельными измеряемыми результатами.
