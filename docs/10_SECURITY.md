# 10. Безопасность и модель доверия

**Версия:** 1.1.0. **Область:** профиль BB-1, P0 и полный исследовательский релиз R1. Документ задает требования будущей реализации. Все числовые ограничения ниже — проектные настройки; результаты проверки должны появиться в отчете приемки. Общие криптографические форматы и состояния определены в [SPEC_BASELINE.md](../SPEC_BASELINE.md).

Подписанные Checkpoint и доказанная полнота до них относятся к P1. Общие требования безопасности P0 проверяются на событиях и фиксированном finalized recovery range; наличие упоминания Checkpoint в описании полной модели не делает этот механизм обязательным для MVP.

## 10.1. Защищаемые свойства и пределы обещаний

BlobBus должен сохранять происхождение события, обнаруживать изменение байтов, отличать повтор от конфликта позиции, восстанавливать последовательность внутри lane и не применять неподтвержденные данные как окончательные. При отказах требуется сохранить уже подтвержденную запись в локальной БД в пределах принятой crash-модели и не превратить неопределенный результат отправки в повторный бизнес-эффект.

Ни подпись, ни публикация в Ethereum не удостоверяют истинность прикладных данных. В частности, подписанный результат GPU-вычисления не доказывает корректность вычисления. Открытая публикация не предоставляет конфиденциальность payload: в демонстрационных наборах запрещены секреты, учетные данные и реальные персональные данные. Прикладное шифрование payload, ротация участников онлайн и удаление данных из блокчейна не входят в R1.

EIP-712 определяет типизированное хеширование и разделение доменов, но прямо не предоставляет replay protection. Поэтому защита BB-1 дополнительно опирается на домен, lane, последовательность, previousEventId, уникальные ограничения и локальный inbox. [Источник: EIP-712](https://eips.ethereum.org/EIPS/eip-712).

Система доверяет выбранному источнику canonicality: явно закрепленному RPC либо собственным EL+CL. Сравнение нескольких RPC полезно для обнаружения расхождений, но не превращается в самостоятельное доказательство консенсуса. Доступность исторического blob обеспечивается проектным архивом и проверяется отдельно от финальности блока.

## 10.2. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-SEC-001 | Все границы доверия из §10.3 реализовать с независимой валидацией входа; metadata publisher и archive не считать доказательством | P0 | Интеграционные подмены на каждой границе |
| REQ-SEC-002 | Проверять точный EIP-712 domain, digest, low-s подпись и разрешенный producer/epoch до допуска к применению | P0 | Негативные криптографические векторы |
| REQ-SEC-003 | Разделить producer signer, publisher transaction signer и учетные данные API/оператора | P0 | Проверка конфигурации, прав и отсутствия producer key у publisher |
| REQ-SEC-004 | Реализовать RBAC и ограничения app/producer на сервере по матрице §10.4 | P0 | Негативные API-тесты каждой роли |
| REQ-SEC-005 | API keys создавать с 256 битами случайного секрета, хранить только проверочное значение, поддержать отзыв и audit | P0 | Проверка формата, БД, отзыва и логов |
| REQ-SEC-006 | Dashboard применять серверные BFF sessions, защиту CSRF и правила cookie из §10.5 | P0 | Browser/API-тесты session fixation, logout, cross-origin write |
| REQ-SEC-007 | Manifest разрешенных identity/epochs фиксировать в релизной конфигурации; любое изменение сохраняет предыдущий manifest и процедуру перехода | P0 | Попытка незаметной замены identity при рестарте |
| REQ-SEC-008 | Контракт, bytecode hash, chainId, deployment block и active fork сверять до разрешения публикации | P0 | Несовпадение конфигурации с RPC |
| REQ-SEC-009 | До дорогих операций применять ограничения размера, схемы, очередей и параллелизма | P0 | Проверка максимума и значения maximum+1 |
| REQ-SEC-010 | Decoder выполнять с ограниченными allocation/depth/count; malformed batch не обрушает reader | P0 | Fuzz corpus и oversized ABI offsets |
| REQ-SEC-011 | Разделить права publisher, reader, control и consumer; reader не получает учетные данные publisher БД | P0 | Проверка SQL grants и network policies |
| REQ-SEC-012 | KZG и подписи проверять закрепленными библиотеками; trusted setup загружать из проверенного артефакта по checksum | P0 | Golden vectors, испорченный setup, startup failure |
| REQ-SEC-013 | Архивное чтение всегда повторяет проверку целостности и привязки к chain occurrence | P0 | Подмена blob, metadata, hash и object key |
| REQ-SEC-014 | Не журналировать секреты, authorization headers, session tokens, raw signed transactions и payload | P0 | Redaction-тесты всех error paths |
| REQ-SEC-015 | Любое изменяющее операционное действие фиксировать с actor, причиной, версией, результатом и requestId | P0 | Проверка audit до и после частичного сбоя |
| REQ-SEC-016 | Секреты, admin endpoints и metrics не публиковать в открытой сети; demo exceptions явно ограничить локальным профилем | P0 | Запуск prod-like с demo auth и port scan стенда |
| REQ-SEC-017 | Остановить опасные действия при неопределенной canonicality, конфликте финальности или signer/config mismatch | P0 | Fault injection; проверка запрета подписи и применения |
| REQ-SEC-018 | Ограничить исходящие URL конфигурацией; пользовательский payload не является адресом RPC, callback или archive endpoint | P0 | SSRF/path traversal/redirect сценарии |
| REQ-SEC-019 | Перед R1 проверить dependency/secret/container scans и критические ручные сценарии §10.10 | P1 | Версионированный security evidence bundle |
| REQ-SEC-020 | Скомпрометированный ключ выводить из эксплуатации по runbook с сохранением evidence; историческую подпись не объявлять автоматически достоверной по createdAtMs | P1 | Учение по компрометации ключа |

## 10.3. Границы доверия и угрозы

| Граница / актив | Недоверенная сторона или отказ | Обязательный контроль | Сохраняемый остаточный риск |
|---|---|---|---|
| Producer → publisher API | Поддельная identity, чужой appId, повтор, конфликт sequence, flood | API scope; EIP-712; manifest; уникальные позиции; лимиты | Разрешенный producer может подписать ложное содержание |
| Scheduler → transaction signer | Ошибка batch, fee, registry, nonce | Signer policy проверяет chainId, to, function, zero value, fees, event set | Ошибка доверенного host может остановить сервис |
| Publisher → Ethereum | Таймаут ответа после принятия, повтор RPC, reorg | Durable raw transaction до send; reconciliation; occurrence state | Включение и цена не гарантируются сервисом |
| RPC → reader | Неверный chainId, ложный receipt, устаревшая finality, неполный log range | Закрепленный источник; сверка block/parent/receipt/log/tx binding; range accounting | Злонамеренный доверенный canonicality provider может обмануть reader |
| Blob retriever → verifier | Чужие bytes, неполный blob, неверные cells/proofs | KZG, versioned hash, длина, frame, bounded decode, signatures | При недоступности всех копий данных восстановление невозможно |
| Archive → reader | Повреждение, удаление, подмена metadata | Hash checks, KZG, chain binding, независимая копия | Архив не доказывает сам по себе canonical inclusion |
| Reader → consumer | Повторная доставка, GAP, equivocation, lease timeout | Локальный inbox и contiguous cursor одной транзакцией с business state | Внешний эффект без downstream idempotency может повториться |
| Browser → BFF | XSS, CSRF, потеря session, подмена scope | Escaping, CSP, cookie, CSRF, серверный RBAC | Доступный пользователю payload нельзя сделать секретным через UI |
| Operator → control plane | Ошибочная массовая команда, повтор запроса | Preview, bounded scope, revision check, audit, idempotent job | Owner остается доверенным администратором deployment |
| Build → runtime | Подмена зависимости, image или setup | Lockfile, checksum, digest, проверяемый CI | Отдельный полный аудит всех upstream компонентов не заявлен |

Финальная схема авторизации — пересечение условий: permission HTTP principal ∩ app scope ∩ producer scope ∩ manifest ∩ подпись ∩ проверка последовательности. Отсутствие одного условия не компенсируется наличием остальных. Publisher должен отвергать successor с неизвестным predecessor; reader может сохранить поздний predecessor и out-of-order occurrence, блокируя consumer до закрытия GAP.

## 10.4. Identity, роли и API keys

### 10.4.1. Матрица действий

Роли относятся к административным пользователям. Producer API key — отдельный principal, не разновидность owner. Все роли дополнительно ограничены разрешенными appId. Доступ к одному stream не должен раскрывать payload другого приложения через поиск, export или SSE.

| Действие | viewer | operator | owner | benchmark_runner | Producer key |
|---|---|---|---|---|---|
| Читать разрешенные события, статусы и опубликованные политики | Да | Да | Да | Только свой стенд | Только при read scope |
| Читать payload, raw signatures и raw evidence | Отдельный payload:read scope | То же | То же | Только fixture/run scope | Отдельный scope |
| Менять scheduler policy, pause/resume dispatch | Нет | Да | Да | Только изолированный benchmark | Нет |
| Retry retrieval, reconcile, DLQ replay | Нет | Да | Да | Только свой run | Нет |
| Создавать/отзывать API keys, управлять пользователями | Нет | Нет | Да | Нет | Нет |
| Менять deployment manifest, trust source, registry | Нет | Нет | Только CLI transition | Нет | Нет |
| Запускать benchmark | Нет | Да, разрешенный стенд | Да | Да, ограниченный preset | Нет |
| Отправлять signed event | Нет | Нет | Нет по одной admin session | Только test producer key | Да, events:publish |
| Получать приватный ключ или raw signed transaction через UI | Нет | Нет | Нет | Нет | Нет |

Payload scope ограничивает выдачу через сервис, но не скрывает уже опубликованные on-chain bytes. Диагностические exports по умолчанию содержат только идентификаторы, состояния и агрегаты. Полный экспорт payload — отдельное аудируемое действие в разрешенном scope.

### 10.4.2. Жизненный цикл credentials

API key состоит из публичного keyId и криптографически случайного секрета длиной 32 bytes. KeyId служит lookup, секрет сравнивается в constant time с сохраненным SHA-256 digest. Это решение применяется к случайным ключам высокой энтропии; пароли пользователей должны храниться с Argon2id, не с быстрым SHA-256. Начальные параметры Argon2id для проекта: memory 64 MiB, iterations 3, parallelism 1; M0 измеряет время на reference host, фиксирует параметры и ограничивает конкурентные login computations.

Ключ показывается только в момент выдачи; повторное чтение секрета невозможно. Запись включает owner, scopes, appIds, разрешенные пары producer/epoch, права serviceClass, createdAt, expiresAt, revokedAt, lastUsedAt. Отсутствие expiresAt разрешено только для явно отмеченного local-demo профиля; prod-like требует срок до 90 суток. Отзыв проверяется на каждом write; кеш read authorization живет не более 5 секунд. Ошибка authentication не раскрывает, существует ли keyId. Authorization header не переносится на redirect.

Первый owner создаётся через форму первоначальной настройки либо локальной командой из stdin/secret file; фиксированного пароля в репозитории нет. Для формы требуется случайный 256-bit код из закрытого локального файла установки (`0600`, без symlink), выдаваемый только явной командой `make setup-code`. Публичный статус сообщает только доступность первоначальной настройки и не содержит кода. HTTP mutation проверяет точный Origin, persisted rate limits, код до Argon2 и строгую схему входа. Role, app, scopes и допустимые lanes определяет сервер; grants на отправку выдаются только при явно отмеченном checkbox, по умолчанию они пусты. Web и CLI используют одну PostgreSQL advisory transaction lock: после создания owner повторная первоначальная настройка закрыта, включая конкурентную попытку и перезапуск. Вход после создания проходит через штатный login/session механизм. Изменение пароля отзывает предыдущие sessions. Recovery owner credential проходит через локальную административную процедуру с audit; универсального HTTP bypass нет. Оператор не видит password hash и не может присвоить себе owner.

## 10.5. BFF session и безопасность браузера

Dashboard хранит session на сервере: случайный session token 32 bytes, в БД — digest, userId, role/scopes, время выдачи, idle/absolute expiry, revokedAt. Начальные пределы: idle 30 минут, absolute 8 часов. После login и смены прав выдается новый идентификатор; logout инвалидирует серверную запись до удаления cookie.

Production cookie: `__Host-bb_session`, `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, без `Domain`. Только явно заданный `local-demo` допускает HTTP на loopback и другое имя cookie с видимым предупреждением. Секреты API, producer keys, session token и raw transactions запрещены в localStorage, sessionStorage, URL и клиентских environment variables. HttpOnly уменьшает доступ script к cookie, но само по себе не защищает mutating requests от CSRF. [Источник: OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

Каждый POST/PATCH/DELETE BFF требует session-bound CSRF token в заголовке и совпадение `Origin` с закрепленным origin. Login отдельно проверяет origin и rate limit. Разрешенные cross-origin credentials не включаются в R1. При отсутствии Origin у служебного CLI используется Bearer API key соответствующего scope, а не cookie route. SameSite не заменяет проверку CSRF token и origin. [Источник: OWASP CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).

Payload отображается как текст/hex либо через ограниченный schema renderer без HTML. Не использовать `dangerouslySetInnerHTML` для пользовательских значений. CSP разрешает только ресурсы собственного origin и явно утвержденные статические источники; скрипты получают nonce, unsafe-eval запрещен в release. `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, ограниченная Referrer-Policy и `Cache-Control: no-store` для sessions, exports и чувствительных API. Браузерный bundle не содержит server configuration или stack traces.

## 10.6. Signer policy и on-chain проверки

Producer key подписывает только Event и Checkpoint BB-1. Publisher использует другой EOA для оплаты и подписи транзакций. Consumer и dashboard не получают ни один из этих ключей. Secret file монтируется read-only только в соответствующий процесс; приватный ключ не задается в command line. Изолированный remote signer — возможное расширение, но R1 должен работать с безопасно ограниченным локальным signer adapter.

Direct fallback использует третий выделенный gas-paying EOA в producer CLI, отдельно от producer Event key и publisher account. Его expected address закрепляется в конфигурации. Fallback signer применяет те же ограничения chain/registry/value/selector/fees; producer не получает произвольный кошелек через API. Отдельный durable fallback nonce ledger сохраняет intent, exact signed network bytes, hashes lineage, receipt/finality и reservations до send. Потеря ответа и replacement обрабатываются теми же правилами UNKNOWN и immutable payload, что у publisher; неопределенность исходного publisher tx не скрывается второй публикацией и ее расходы учитываются отдельно.

Перед каждой подписью transaction signer проверяет: ожидаемый chainId; точный registry; zero ETH value; selector разрешенной функции; blobIndex=0; ровно один blob при blob publication; допустимые размеры/count; nonce reservation; неизменяемый event set; максимальный execution fee, blob fee, total reservation. У signer нет разрешения произвольного `sendTransaction` из UI. Проверка сравнивает фактическую транзакцию с persisted intent, а не только ответ scheduler.

При старте проверяются deployment address, code hash без ошибочной подмены на metadata hash, ABI/version и deployment block. Если code отсутствует или отличается — readiness для publication=false. Permissionless registry не исключает чужую публикацию недопустимого batch: reader проверяет полные bytes и все event signatures самостоятельно. EVM не получает содержимое blob из EIP-4844 как обычные calldata; контрактная metadata не заменяет off-chain verification. [Источник: EIP-4844](https://eips.ethereum.org/EIPS/eip-4844).

KZG adapter загружает trusted setup, checksum которого находится в release manifest. Отсутствие/несовпадение setup блокирует blob path; автоматическая загрузка произвольного setup URL при старте запрещена. c-kzg revision, binding revision и поддерживаемая архитектура фиксируются вместе; vectors выполняются после сборки native binding. [Источник: c-kzg-4844](https://github.com/ethereum/c-kzg-4844).

## 10.7. Входные ограничения и устойчивость к перегрузке

Порядок intake: транспортный body limit → parse/wire schema → authentication/scope → cheap domain/length checks → request rate limit → digest/signature/manifest → dedup и authentic conflict lookup → application schema eligibility → predecessor и capacity checks → atomic durable insert. Дорогие ошибки не должны обходить rate limits. Бизнес-схема payload не должна скрыть настоящий конфликт двух подписанных позиций: authentic competing event сохраняется как evidence и блокирует lane, даже если его application payload schema недопустима. Недействительная подпись такого права не дает.

Повтор уже принятого eventId проверяет равенство подписываемых полей и payload и возвращает существующий admission receipt без нового quota debit; другая валидная подпись того же digest также является duplicate. Одной content row, записанной только для evidence, недостаточно для200: требуется ранее зафиксированный durable admission. Заполнение backlog само по себе не превращает принятый ранее повтор в новый admission. Sequence, уникальность и резервирование емкости повторно проверяются внутри транзакции; conflict evidence фиксируется отдельным правильным путем до ответа409, а не теряется вместе с rollback admission.

Базовые лимиты: HTTP JSON 131072 bytes, payload 8192 bytes, records/batch 256, ABI batch 126972 bytes, очередь 100000 событий и 5000 на producer, read page max 500, SSE hint buffer 1000. Это независимые ограничения. Для бинарного payload в JSON проверяется размер декодированных bytes; строка hex не считается payload того же размера по числу символов.

Дефолты сети сервиса: header timeout 10 секунд; body receive timeout 15 секунд; request processing timeout 30 секунд; не более 32 конкурентных crypto/decode задач на reference host и отдельный ограниченный worker pool, исходно 4 worker. Rate limit по keyId и producer должен включать invalid attempts и не позволять умножить fairness созданием stream. Начальный intake bucket — 20 запросов/секунду на producer с burst 40, глобально 200/секунду с burst 400; эти значения versioned и проверяются нагрузкой, а не объявляются производительностью системы.

ABI offsets, длины массивов, padding, enum/serviceClass, числа и строки проверяются до allocation. Нельзя передавать attacker length напрямую в buffer allocation. Archive downloader вводит предел результата, timeout и ограниченное число параллельных fetch; gzip/brotli transport не должен расширять данные без лимита. Декомпрессия прикладного batch в BB-1 отсутствует. Пагинация и SQL используют параметризованные запросы; произвольный sort/SQL/table name от клиента запрещен.

## 10.8. Архив, сеть и права хранилищ

Object key строится из нормализованных chain/registry/block/transaction/blob identifiers, а не из пользовательского filename. Запрещены `..`, абсолютные пути и отсылки к произвольным URL. Archive endpoint и RPC allowlist задаются оператором в конфигурации; изменение требует применения проверенной config revision. Redirect на другой host отклоняется. Разрешенный локальный MinIO endpoint оформляется явным исключением для стенда, не общим запретом private IP.

Writer имеет put/get на свой prefix, reader — get/list нужного диапазона, backup job — отдельные права. Delete не доступен обычному publisher/reader. Archive metadata содержит источники, hashes, длины, codec и время получения; доверять ей без bytes verification нельзя. Обнаруженный CORRUPT object помещается в quarantine с отдельным идентификатором, исходное evidence сохраняется; исправленная копия публикуется после проверки и не скрывает факт инцидента.

PostgreSQL roles отделяют publisher, reader и control. Shared PostgreSQL instance допустим, общий superuser credential для сервисов — нет. Миграционный owner не передается runtime. SQLite consumer хранит inbox, business data и cursor в одной БД; файловые права не дают другим контейнерам запись. S3, PostgreSQL и internal metrics ports доступны только внутренней сети либо loopback.

## 10.9. Логи, audit и безопасная остановка

Structured log содержит timestamp, service, deploymentId, release, requestId, severity, code и разрешенные identifiers. Payload, API key, cookie, Authorization, database URL password, signer key, raw transaction, полный upstream URL с credentials и unrestricted exception object удаляются до сериализации. EventId/txHash допускаются в логах, но не как Prometheus labels.

Audit записывает actorId, scope, действие, target, reason, before/after revision, operationId, outcome, timestamp и requestId. Отклоненные owner-level операции также аудируются. Audit является операционным журналом, а не заявлением криптографической неизменяемости при компрометации host. В R1 его сохраняют вместе с policy history без автоматического удаления.

Safe stop имеет две отдельные ручки: intake pause и dispatch pause. Остановка dispatch запрещает новые подписи/отправки, но сохраняет read-only reconciliation уже отправленного и archiving. Consumer safe stop запрещает новые business commits, но не удаляет inbox. Любая уже подписанная транзакция остается потенциально исполнимой; остановка процесса и lease revocation не отменяют ее. Восстановление происходит только после проверки сохраненных attempts и контекста сети.

## 10.10. Проверка безопасности R1

Security evidence включает отрицательные tests для всех ролей/scopes; domain/signature malleability/replay vectors; poisoned metadata; лимиты decoder; CSRF/session/logout; XSS payload; secret redaction; SQL/URL/path attacks; отказ archive и RPC; переполнение очереди; повтор после неизвестного результата send; несовпадение code hash; dependency и container scans с pinned database timestamp.

Для находок записываются reproduction, impact, affected release, correction и regression test. Эксплуатируемый путь к раскрытию ключа, обходу signature/authorization либо повторному необратимому применению блокирует R1. Ложноположительное срабатывание scanner закрывается письменным обоснованием. Отсутствие findings не называется независимым security audit. Сценарии восстановления находятся в [15_RUNBOOKS.md](15_RUNBOOKS.md).

## 10.13. Безопасность Jobs и remote workspace

[Глава24](24_LOCAL_CRUD_AND_CLOUD.md) расширяет RBAC scopes `jobs:read`, `jobs:write`, `jobs:publish` и workspace access. Local owner/operator не получает неограниченный signer: только configured app/lane/classes. BFF проверяет current local account/role/grants; внутренний producer не доверяет actor из клиентского JSON. Disable user отзывает session и немедленно прекращает BFF access даже до remote membership reconcile.

Cloud runtime role — non-owner/non-superuser/NOBYPASSRLS; schema не exposed в Data API, anon/authenticated grants отсутствуют. RLS USING/WITH CHECK и BFF authorizations защищают PRIVATE/WORKSPACE views, note authorship и app scope. Проверить запрет смены ownership через PATCH, actor leakage в pool и cross-workspace IDOR. CA/hostname verification и TLS обязательны; service/migration DSN, password и Supabase admin credentials не попадают в NEXT_PUBLIC, JS, logs или отчёт.

Local CRUD не даёт права удалять signed history. Delete/clone/publish races, revision overflow, body limits, idempotent commit recovery и note XSS входят в security review. Cloud metadata и опциональный AI output не являются командами для signer, SQL, fee changes или установки статусов событий. Провайдер недоступен — partial degradation с сохранением unsaved form, без ложного success и без перехода на анонимную/public БД.
