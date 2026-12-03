# BlobBus: аудит Dashboard, облачных данных и наблюдаемости

Дата: 03.12.2026. Исходная версия: `main`, commit `ce36480c02c782b7158d0616b31c9a5eaa003796`, предыдущий runtime `5b06fb32988fbd71d775a267f1e06cb251fd9619`.

Область: `apps/dashboard`, cloud SQL connector, транзакционные наблюдения, прикладные метрики. Общие релизные документы и frozen inputs не изменялись. Этот файл описывает новый локальный аудит; ранее сохранённые результаты не переименованы в новые испытания.

## 1. Итог

Найдены и исправлены четыре конкретных несоответствия. Проверены реальные исходники, BFF, PostgreSQL и пользовательские сценарии в production-сборке Next.js. Код аккаунтов, первого владельца, локальных заданий, workspace/RLS/CAS, политик, восстановления и исследования содержит работающие реализации; это не коллекция незаполненных страниц. Полная физическая приёмка, HTTPS внешнего origin, восстановление пользовательского стенда и все нормативные подслучаи этим ограниченным прогоном не подтверждаются.

| Дефект | Фактическое влияние | Изменение | Связь с ТЗ |
|---|---|---|---|
| Общий `useWrite` признавал неизвестным исходом только HTTP 503 | JSON 500/502/504 от промежуточного сервера после фактического commit сбрасывал ключ и разрешал редактировать исходную команду | При любом 5xx сохраняются прежний ключ и signature тела; форма остаётся заблокированной до точного повтора | REQ-API-015, REQ-UI-008/019, REQ-APP-008/013/017, REQ-CLOUD-006; T-UI-004/005, T-APP-008/012, T-CLOUD-006 |
| Policy editor читал sessionStorage вне try и автоматически удалял несовместимую команду | Отказ браузерного хранилища мог сломать экран; повреждённая запись могла забыть незавершённую активацию и разрешить другую команду | Новые действия блокируются при ошибке чтения/формата. Добавлены повтор чтения и подтверждённый сброс именно ранее показанных повреждённых bytes. Более новая запись не удаляется | REQ-API-015, REQ-UI-005/008/019/020; T-UI-004/005 |
| Cloud SQL DSN с IPv6 literal сохранял URI-скобки | `URL.hostname` возвращал `[::1]`, `isIP` давал 0; драйвер получал неверный socket hostname и SNI | Скобки убираются перед socket/TLS identity check. DNS по-прежнему использует SNI; CA verification не ослаблена | REQ-CLOUD-003/013; T-CLOUD-003 |
| §24.7 был покрыт только общими HTTP metrics | Нельзя было отдельно измерить cloud class, SQL acquisition, конфликт, отказ provisioning или фактический inventory черновиков | Добавлены ограниченные cloud metrics и transaction observer; совместно с core agent добавлен producer collector и счётчик отказов JobDraft | REQ-CLOUD-017, REQ-APP-013; T-CLOUD-009/012, T-APP-012 |

Согласованная дополнительная правка: русский текст ошибки `READER_EVENT_MISMATCH` в Dashboard для новой проверки целостности metadata, добавленной core agent в SDK.

Точная привязка к backlog: общий write/retry охватывает `BB-049`, `BB-074–076`, `BB-078`, `BB-080–081`; policy recovery относится к `BB-051`; IPv6/TLS к `BB-077` и `BB-082`; прикладная наблюдаемость к `BB-054`, `BB-078–079`, `BB-081–082` и producer CRUD `BB-074–076`. Новые регрессии закрывают описанные подслучаи соответствующих T IDs, а не все нормативные подслучаи этих задач целиком.

## 2. Что именно проверено в коде

- `auth.ts`, `initial-setup.ts`, `users.ts`, `keys.ts`: создание первого владельца защищено setup code, Origin/CSRF и persistent limits; права выводятся из серверной конфигурации. Изменение пароля/роли/scopes отзывает существующие sessions через trigger `bump_auth_revision`. Создание аккаунта владельцем и выдача облачного доступа являются отдельными операциями.
- `server.ts`, JobDraft client и `web/ui/jobs.tsx`: BFF проверяет текущую session, роль и scopes; UI использует реальные CRUD/publish routes. Состояния применения/ACK не заменяются фактом создания черновика или публикации.
- `cloud.ts`, `cloud-documents.ts`, `cloud-members.ts`, `packages/db/src/cloud.ts`: текущая local identity, membership epoch, installation и app scope проверяются заново. Cloud DML/receipt/audit находятся в одной удалённой SQL transaction. CAS и стабильные idempotency receipts существуют. Receipt не копирует профиль, фильтр или текст заметки. Membership provisioning не изображает распределённую ACID transaction с local account creation.
- Cloud migrations: раздельные runtime/provision/migration роли, RLS, запрет escalation и отдельный migration ledger. Настоящие PostgreSQL policy checks и отрицательные TLS probes выполнены заново.
- Policy/recovery UI: серверные операции и bounded polling, сохранение исходной команды при неизвестном результате; новая защита восстановления policy storage проверена в браузере.
- Research UI и серверные контроллеры: dry-run/preflight, pinned manifest/budget, сохранённый run, stop/resume/export присутствуют. UI сохраняет различие моделирования и сетевого запуска. Полный эксперимент на сети и reference-host performance campaign остаются самостоятельными испытаниями; наличие UI их не заменяет.

Полнота этих вертикальных реализаций не означает автоматический PASS всех REQ: нормативные T-CLOUD/T-UI включают дополнительную матрицу внешнего origin, устройств, restart, backup/rotation, browser/accessibility и настоящих отказов.

## 3. Изменённые файлы этой зоны

```text
apps/dashboard/web/ui/api.ts
apps/dashboard/web/ui/policy-editor.tsx
apps/dashboard/src/cloud-telemetry.ts
apps/dashboard/src/server.ts
apps/dashboard/test/cloud-browser.mjs
apps/dashboard/test/cloud-workspace.mjs
apps/dashboard/test/policy-browser.mjs
packages/db/src/cloud.ts
packages/db/src/transaction.ts
packages/db/test/cloud-configuration.test.mjs
packages/db/test/transaction-observer.test.mjs
packages/observability/src/metrics.ts
packages/observability/test/telemetry.test.mjs
```

Смежная producer часть выполнена core agent: `draft-metrics.ts`, `draft-service.ts`, `draft-api.ts`, `test/draft-metrics.test.mjs` и пояснение в producer README. Зависимости и lockfile не менялись. Optional observer сохраняет совместимость существующих вызовов `inTransaction`.

## 4. Реальные проверки 03.12.2026

Среда: Node.js `22.21.1`, pnpm `10.18.3`, PostgreSQL `17.12`, Google Chrome for Testing `145.0.7632.6`. PostgreSQL-кластеры изолированы на каждый запуск, TCP loopback и SCRAM; cloud qualification дополнительно включает проверяемый TLS. Browser: desktop 1366×768, mobile 390×844 в workspace; 360×800 в policy flow. Это один физический исполнитель, а не новый запуск на двух пользовательских устройствах.

| Команда/проверка | Результат | Evidence |
|---|---|---|
| `pnpm --filter @blobbus/db --filter @blobbus/observability build` | PASS | Завершение `tsc -b` для обоих пакетов |
| `pnpm --filter @blobbus/dashboard typecheck` | PASS | Серверные и web TypeScript checks |
| `pnpm --filter @blobbus/dashboard build` | PASS | Production Next.js webpack build; новые UI использованы в последующих браузерных тестах |
| `node --test packages/db/test/cloud-configuration.test.mjs packages/db/test/transaction-observer.test.mjs packages/observability/test/telemetry.test.mjs` | PASS, 17/17 после независимого review; первоначально 15/15 | `dashboard-cloud-unit-final-review.log`; первоначальный `dashboard-cloud-unit.log` |
| `BB_TEST_CLOUD_TLS=1 bash packages/db/test/postgres.sh test/cloud-rls.mjs` | PASS, 1/1 | `dashboard-cloud-rls.log` |
| `BB_TEST_CLOUD_BROWSER=1 BB_TEST_CLOUD_TLS=1 bash packages/db/test/postgres.sh ../../apps/dashboard/test/cloud-workspace.mjs` | PASS, 1/1; финальный повтор после независимого review также PASS | `dashboard-cloud-browser-final.log`; предыдущий успешный `dashboard-cloud-browser-recheck.log` |
| `bash packages/db/test/postgres.sh ../../apps/dashboard/test/policy-browser.mjs` | PASS, 1/1 | `dashboard-policy-browser.log` |
| `BB_TEST_CLOUD_TLS=1 bash packages/db/test/postgres.sh ../../apps/dashboard/test/cloud-workspace.mjs` после последнего review | PASS, 1/1; реальные HEAD requests и исходный BFF failure при отказе registry | `dashboard-cloud-final-review.log` |
| Scoped `tsc -b` после последнего review | PASS | DB + Dashboard references пересобраны перед targeted проверками |
| ESLint для изменённых файлов этой зоны | PASS; последние targeted повторы также PASS | `dashboard-eslint.log`, `dashboard-final-eslint.log`, `dashboard-review-eslint.log` |
| `git diff --check` для изменённых файлов этой зоны | PASS | Нет whitespace errors |

Для запуска в текущей восстановленной среде перед командами подключался `../r1-2026-12-03/env.sh`; он задаёт инструменты и `BB_TEST_PG_TRANSPORT=tcp`. Этот путь не является требованием пользовательского стенда.

### Содержательные новые assertions

1. Реальный profile PATCH сначала успешно выполняется BFF и фиксируется в PostgreSQL, затем browser harness заменяет его ответ на JSON 500, 502 или 504. Форма удерживает ввод и блокирует изменение. Повтор имеет тот же UUID key и точное тело; operationId/resourceId/revision/outcome совпадают, requestId нового HTTP запроса отличается. SQL revision возрастает ровно один раз.
2. Реальная недоступность runtime SQL LOGIN оставляет неподтверждённое изменение в форме. Local session доступна; cloud GET/write дают безопасный отказ. Последняя метка успешного remote COMMIT не меняется. После восстановления повтор исходной команды даёт подтверждённую запись.
3. Повреждённая policy command не удаляется автоматически. Отмена подтверждения сохраняет bytes. Более новая запись переживает подтверждение старого сброса. Запрет `Storage.getItem` не разрушает страницу; после восстановления доступа повтор чтения разблокирует её. До разрешения состояния не создано ни одной server-side policy command. Старый сценарий lost activation response и reload также проходит.
4. Cloud connector сохраняет DNS SNI, корректно разбирает IPv4/IPv6, оставляет `rejectUnauthorized: true`, проверяет настроенное имя независимо от переданного callback name и отвергает чужой SAN. Реальный TLS/RLS тест дополнительно отвергает неверный CA/hostname и downgrade options.
5. Transaction observer измеряет ожидание acquisition отдельно, не сообщает commit при rollback, failed connect или неизвестном COMMIT. Исключения observer до/после commit не меняют результат и не вызывают второй commit/rollback.
6. Cloud BFF integration реально вызывает успешные writes, 409 CAS, 5xx schema failures, failed provisioning и runtime outage; соответствующие metrics наблюдаются. Metrics не содержат credentials, workspace/user/event identifiers, note body или digest secret. Registry отвергает произвольные label keys/values.
7. Независимый review обнаружил возможность исключения registry при учёте provisioning failure. Вызов сделан best-effort; специальная инъекция `METRIC_SERIES_BUDGET` проверяет, что исходный BFF `404 WORKSPACE_NOT_FOUND` сохраняется и внутреннее имя ошибки не возвращается клиенту.
8. Fastify автоматически предоставляет HEAD для GET routes. HEAD нормализован как чтение для всех cloud metric classes. Реальные `api.inject` HEAD проверки health/workspaces/profile/views/notes/operation возвращают 200 с пустым body, увеличивают только правильные read counters и не меняют write counters.
9. При overlap двух registrations прежняя cleanup closure могла оживить уже закрытого observer. Теперь каждая registration имеет отдельный token, выбирается последняя активная; detach безопасен в любом порядке и идемпотентен. Регрессии проверяют оба порядка, повторный detach, две registrations одного observer и отсутствие callback в последующих transactions после detach всех registrations. Это исправления прикладной наблюдаемости в рамках REQ-CLOUD-017, BB-054/081/082, T-CLOUD-009/012.

Первый прогон нового cloud browser regression завершился FAIL из-за слишком строгой проверки теста: он сравнивал `requestId` повторного HTTP запроса с исходным. Стабильность receipt при этом уже была подтверждена. Assertion исправлен: immutable receipt сравнивается отдельно, разные requestId проверяются явно. Итоговый повтор PASS; первоначальный лог сохранён как `dashboard-cloud-browser.log`.

## 5. Семантика новых метрик

| Метрика без префикса `blobbus_` | Что она измеряет | Labels/границы вывода |
|---|---|---|
| `cloud_requests_total` | Завершённые BFF cloud HTTP responses, включая повторы | `operation`: 10 фиксированных классов; `state`: 2xx/3xx/4xx/5xx |
| `cloud_request_duration_seconds` | Полное время BFF запроса, включая текущую авторизацию и SQL | Fixed operation class; histogram, секунды |
| `cloud_errors_total` | Завершённые cloud HTTP 4xx/5xx | Fixed operation class и status class; не анализирует текст ответа |
| `cloud_conflicts_total` | HTTP 409 cloud commands | Включает revision/idempotency/quota conflict; не считается только CAS |
| `cloud_provisioning_failures_total` | Неуспех вызова membership provisioning после BFF auth/rate/input checks | 4xx/5xx; процессный счётчик попыток, не durable audit count |
| `cloud_pool_acquire_duration_seconds` | Реальное время `pool.connect`, включая ожидание свободного клиента и установку соединения | runtime/provision, histogram; не подменяется общей latency SQL операции |
| `cloud_pool_acquire_failures_total` | Отказы acquisition | runtime/provision; SQL failure уже после acquisition сюда не входит |
| `cloud_pool_waiting` | Длина очереди pool на последней наблюдавшейся границе transaction | runtime/provision; не непрерывный sampled gauge |
| `cloud_last_successful_commit_timestamp_seconds` | Время последнего подтверждённого PostgreSQL COMMIT процесса | runtime/provision; включает read-only transactions; отсутствует до первого наблюдения; не повышается при UNKNOWN |
| `job_drafts` | Фактические committed SQLite rows приложения producer | DRAFT/PUBLISHED, все owners настроенного app, явный 0; не размер текущего UI snapshot |
| `job_draft_command_failures_total` | Завершённые неуспешные HTTP create/update/delete/publish | Fixed operation + closed reason codes; считает попытки/replays, не уникальные команды |

HTTP health endpoint может вернуть 200 с business state UNAVAILABLE: это корректный ответ проверки состояния, а не HTTP error. Для доступности следует использовать само состояние health, failures acquisition и возраст последнего подтверждённого commit. Metrics не присваивают событию VALID/FINALIZED/APPLIED и не заменяют audit или receipts. Process-local counters сбрасываются при перезапуске: при прежнем наборе labels Prometheus наблюдает reset той же series и новый интервал наблюдения процесса. Timestamps после restart появляются только после реального COMMIT.

## 6. Задания для фактического пользовательского стенда

Сервер и PostgreSQL на машине A, клиент приложения на физически другой машине B удовлетворяют принятой владельцем учебной топологии. Не нужен третий узел, обязательный Supabase или дополнительный коммерческий provider. Предыдущий такой запуск подтверждён владельцем; ниже описано повторное испытание нового release, которое пока не выполнялось агентом.

### ST-DASH-01. Идентификация release и безопасная подготовка

Зафиксировать итоговый Git commit, lockfile/schema/manifest hashes, установленные версии Node/pnpm/PostgreSQL/browser, UTC timestamps начала и окончания и реальный HTTPS origin. Сохранить только безопасные fingerprints и факт наличия secret files. Для повторной демонстрации использовать сохранённые данные/`make resume`; подготовку пустой установки выполнять в отдельном каталоге/volumes. Записать, какие функции конфигурации включены, включая cloud.

PASS: release воспроизводится из фиксированного commit, preflight/migrations успешны, никакой credential не попал в manifest/log/screenshots. Отсутствие cloud endpoint даёт BLOCKED cloud acceptance, не PASS offline режима.

### ST-DASH-02. Первый администратор и полный аккаунтный сценарий

На пустой изолированной установке открыть продукт, получить setup code штатной `make setup-code`, создать первого owner через UI и войти. Проверить, что второй клиент не может создать второго bootstrap owner старой формой. Через Users создать отдельного viewer/operator с нужными app/scope; войти новым аккаунтом, сменить пароль, выйти. Проверить прежнюю session после password/role/scope change. Облачный профиль открыть после отдельного назначения membership; намеренно сорвать provisioning и повторить его без повторного создания local account.

PASS: один bootstrap owner; постоянная session и current scopes; старые sessions недействительны после отзыва; pending/failed облачный доступ виден честно; повтор provisioning безопасен. Evidence: sanitized HTTP codes/requestIds и account/membership state без паролей/куки.

### ST-DASH-03. Полный локальный CRUD и публикация

Через Jobs создать отдельный непубликуемый draft, обновить страницу, изменить поля, повторно открыть, удалить, перезапустить сервисы штатным сохранением состояния и подтвердить отсутствие записи. Второй draft опубликовать. Проверить повтор Publish, затем запрещённые Update/Delete опубликованного snapshot. Через read-only диагностику подтвердить physical deletion первого draft и сохранение immutable snapshot/outbox/receipt второго.

PASS: CRUD действительно в local database; после publish eventId и sequence не меняются; новый клик/повтор не создаёт второй effect. Состояния ожидания, применения и ACK отображаются раздельно. Это T-COURSE-010 и T-APP-001…008, без замены UI SQL-командами.

### ST-DASH-04. Общая запись и CAS на реальных клиентах

На A и B открыть независимые авторизованные sessions одного разрешённого рабочего пространства. Изменить профиль на A, прочитать подтверждённую revision на B после refresh/новой session. Создать WORKSPACE view и заметку на реальный доступный eventId; открыть на втором клиенте. Для CAS оба клиента редактируют одну revision: A сохраняет, B пробует прежнюю revision, получает 409, сохраняет свой ввод, сравнивает с актуальными данными и только затем явно применяет изменение.

PASS: B читает server-persisted revision, а не browser cache; нет silent overwrite. Изменение заметки не меняет подпись/финальность/cursor события. Зафиксировать время успешного commit/read; при здоровой сети видимость не позднее 10 секунд через установленный polling либо явный refresh.

### ST-DASH-05. Unknown response и browser command recovery

В выделенном test proxy вернуть JSON 500, 502 и 504 после того, как BFF уже подтвердил upstream commit. Выполнить повтор через UI. Отдельно потерять response policy activation и перезагрузить страницу. На тестовой session проверить запрет чтения браузерного storage и повреждённую сохранённую policy command; восстановить доступ, сверить историю и провести явно подтверждённый local reset только для повреждённой записи.

PASS: exact key/body повторяются; ровно одна revision/operation/event sequence; подтверждённый receipt не копируется как raw user data. До разрешения UNKNOWN нельзя отправить новую изменённую команду. Reset браузерной записи не изображается отменой server operation. Старое подтверждение reset не удаляет command bytes, которые были заменены после чтения.

### ST-DASH-06. Изоляция, SQL роли и TLS

Подготовить owner/operator/viewer/benchmark_runner и два workspace/app scope. Проверить direct BFF запросы вне разрешённого scope, PRIVATE view другого автора, чтение content без payload:read, replay receipt после membership/app revoke. Под runtime SQL login проверить запрет DDL/TRUNCATE/SET ROLE к provision/migration, membership write и смены immutable ownership. Выполнить нормальное TLS соединение, wrong CA, wrong hostname и DSN downgrade. Если стенд использует IPv6 literal, проверить SAN этого IP отдельно; DNS SNI сохраняется.

PASS: сервер отказывает независимо от скрытых кнопок; RLS не обходится ролью owner приложения; только проверенный TLS. Evidence не включает DSN/passwords. Все проверки делаются специальными test identities в изолированных данных.

### ST-DASH-07. Cloud outage без остановки основного потока

В изолированной конфигурации временно заблокировать только cloud runtime соединение/роль. Оставить local control DB, producer, publisher, reader и consumer доступными. Попробовать cloud write, сохранить введённые поля, проверить stale/error и локальный вход/Jobs. В тот же период провести разрешённое локальное задание по основному pipeline. Восстановить cloud и повторить прежнюю команду.

PASS: нет ложного save success, dirty fields удержаны, локальная работа не зависит от cloud availability. После восстановления нет дубля. В metrics видны failures/duration, старый last successful commit не обновляется во время отказа, после реального COMMIT появляется новая метка. Не записывать «pipeline продолжился», если наблюдался только HTTP login.

### ST-DASH-08. Provisioning reconciliation и отзыв доступа

Создать local account, сорвать remote grant после local commit, повторить membership command. Затем отключить local account, выполнить штатный `pnpm cloud:reconcile` с владельцем и server-only command/session files, повторить reconciliation. Снова включить аккаунт; до нового явного grant старый membership epoch не должен возвращать доступ. Выполнить явный grant и ещё раз cleanup.

PASS: local account не теряется и не дублируется; операция проходит PENDING/FAILED/APPLIED честно; повтор идемпотентен; старый epoch не открывает workspace; cleanup не удаляет более новое явное предоставление доступа.

### ST-DASH-09. Backup/restore и credential rotation

Снять pre-demo backup схемы/rows/receipts общей PostgreSQL штатными средствами и восстановить в отдельную БД. Проверить migration ledger/checksums, revisions, membership epochs, RLS, receipt replay и отсутствие возрождения удалённых ресурсов. Измерить последний защищённый commit и фактическое время восстановления; сравнить с RPO≤24 h/RTO≤4 h. В отдельном упражнении сменить server runtime/provision credential, обновить secret files, завершить прежние тестовые соединения и штатно перезапустить BFF/пересоздать pools с сохранением state. Проверить новый verified TLS connection и отказ старого credential: cloudPool читает DSN при создании и не поддерживает горячую ротацию одной заменой файла. Event signer/domain, стабильные session/control keys и installation identity при этом не меняются.

PASS: сохранено содержимое, revision, scope и idempotency; есть фактические RPO/RTO, безопасный restore report и redaction scan. Успех автоматизированного локального restore test не объявляется выполненным восстановлением пользовательской БД.

### ST-DASH-10. Quotas, наблюдаемость и UI приёмка

На изолированных данных проверить одновременные writes на quota boundaries: 100 views/user/workspace и 10000 notes/workspace, 30 cloud writes/minute, body limits и max pool 5. Измерить connection acquisition, BFF latency и recovery. Через защищённый `/metrics` прочитать новые fixed-label series; вызвать success/409/5xx/provision failure, создать/удалить/publish draft и сопоставить gauges с committed SQL inventory. Проверить отсутствие credentials и user content в metrics, bundle, response errors и собранных public evidence; DOM не содержит серверных/чужих секретов и не сохраняет пароль/setup code после завершения формы. Введённые password/setup-code fields, разрешённый однократный показ собственного API key и обычное отображение доступных пользователю данных не являются нарушением этого критерия.

Пройти основные routes с клавиатуры на 360/390/1366/1920 CSS px и zoom 200%: Jobs, Events/occurrences/content, Streams/policy, workspace/profile, accounts, research. Проверить focus, loading/empty/stale/error/conflict, back/forward и refresh. В research выполнить доступный preflight/run/stop/export, сохранив источник результата и pinned manifest; сетевую кампанию запускать только в согласованной тестовой среде с установленным лимитом.

PASS: нет горизонтального переполнения всего интерфейса/перекрытых действий, ошибки доступны текстом, uint64/wei точны, counted failures не выдаются за unique failures, секреты отсутствуют. Все наблюдения привязаны к release, времени и конкретным T/REQ; неисполненные browser/network подслучаи сохраняют NOT_RUN/BLOCKED.

## 7. Что передать интегратору

Содержательные изменения интегрированы root в commit `6860a92a04df66e1f6fd2d84a07254e29566ffbf`, включая согласованную producer часть. Итоговые общие pipeline results фиксирует интегратор. Frozen checksums и прежние physical-device evidence остаются прежними. Новые локальные PASS не закрывают автоматически полный G6/G7, внешний HTTPS/DR, независимый security review или академическую защиту.

## 8. Независимая сверка стендовых инструкций

Выполнена read-only сверка APP/CLOUD/UI/observability/first-owner/HTTPS разделов `docs/LOCAL_STAND_COMPLETION_TZ.md` с CLI, конфигурацией, сервисными файлами и SQL helper текущего кода. Сам документ этим агентом не редактировался. Замечания переданы root и автору документа; окончательная версия проходит общую проверку интегратора.

| Уточнение | Фактическое основание и исправленная инструкция |
|---|---|
| Разные квоты draft и outbox | `apps/demo-producer/src/drafts.ts`: предел 10000 строк DRAFT на app. Штатный `--pending-limit 64` в `packages/ops/src/dev.ts` относится к PENDING_SIGNATURE outbox. В последней просмотренной редакции ТЗ эти ресурсы разделены. |
| Прямые cloud CLI | `apps/dashboard/src/cli.ts` не загружает `BB_CONFIG_FILE`/`PROFILE`. Требуются существующие installation `BB_CONTROL_DB_URL_FILE`, `BB_SESSION_KEY_FILE`, `BB_CONTROL_DIGEST_KEY_FILE`, `BB_APP_MANIFEST_FILE`, доверенный `BB_APP_MANIFEST_SHA256`, `BB_SCHEMA_DIR` плюс CLOUD переменные. Новые примеры путей сверены с `storage()` и `serviceKey()`. Raw owner token/CSRF files не заменяются JSON `BB_OPS_SESSION_FILE`. |
| HTTPS до старта local-full | `gatewayTransport()` требует HTTPS origin; без заранее заданного `BB_PUBLIC_ORIGIN` launcher выбирает HTTP loopback и отклоняет local-full. Env и TLS proxy должны быть подготовлены до первого `make start`, а не только перед последующими ops commands. |
| Ротация cloud SQL credentials | DSN читается один раз при создании Pool. После смены role password и secret files требуется штатный restart/recreation pools с сохранением state. В последней просмотренной редакции ТЗ это указано. |
| Cloud backup host и роль | `infra/recovery/pg-native.sh` capture принимает DNS/IPv4 `PGHOST`, не IPv6 literal; при IPv6-сети подходит DNS с AAAA и правильным SAN. Backup login должен иметь `SET ROLE bb_cloud_migrator`. Helper принудительно задаёт `PGSSLMODE=verify-full` и проверяет private passfile. Runtime cloudPool при этом поддерживает IPv6 literal с IP SAN. |
| Точность DOM и restart criteria | Разрешённые ввод и однократный показ собственного секрета не запрещаются; не допускаются server/foreign secrets и нежелательное persistence. Счётчик после restart сбрасывается, а новый labelset не обещается. |
| Полнота новых regression assertions | HEAD учитывается в read class; throwing/переполненный metrics registry не меняет исходный HTTP failure; detach всех observers исключает callbacks после detach; старый policy reset не удаляет заменённые bytes. Эти случаи уже проверены целевыми автоматизированными тестами, отдельный физический стенд только ради них не требуется. |

Сверены имена новых metrics, semantics подтверждённого COMMIT (включая read-only), sampled waitingCount, failed acquisition отдельно от SQL failure, conservative exact retry любого 5xx, storage fail-closed, RLS/current-scope/reconcile и TLS verification. Обязательных дополнительных providers или физических узлов не введено; новая физическая квалификация не заявляется.
