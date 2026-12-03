# Доведение BlobBus по ТЗ: проверка 3 декабря 2026 года

## Результат и границы

В `main` исправлены шесть обнаруженных дефектов и завершена прикладная наблюдаемость, предусмотренная §24.7 / REQ-CLOUD-017. Код зафиксирован в `6860a92a04df66e1f6fd2d84a07254e29566ffbf`. Последующие изменения этого комплекта относятся к документации и evidence. Исходная проверенная точка истории: `ce36480c02c782b7158d0616b31c9a5eaa003796`, включающая пользовательский runtime `5b06fb32988fbd71d775a267f1e06cb251fd9619`.

**Локальные проверки исправленного кода прошли. Полный R1 остаётся BLOCKED до стендовых работ.** В частности, ещё нужны квалификация окончательной установки и образов, настоящий live reorg driver, нормативный reference host, полная исследовательская матрица и независимый повтор. Это не подписанный release ACCEPT и не заявление о прохождении всех G0–G8.

Пользователь получил отдельное [полное ТЗ для стенда](../../../docs/LOCAL_STAND_COMPLETION_TZ.md), [машинный список работ](../../../docs/LOCAL_STAND_CHECKLIST.json) и обновлённый [AGENTS.md](../../../AGENTS.md). В них предусмотрены команды, зависимости, ресурсы, assertions, артефакты и правила остановки. Отчёт и презентация в этой инженерной задаче не перерабатывались.

## Исправления

| Изменение | Было и почему это важно | Результат | Привязка |
|---|---|---|---|
| Reader metadata identity | `ReaderEventClient.get()` сверял внешний eventId/domain, но не пересчитывал digest из metadata и payloadHash. Подменённые поля могли попасть в BFF/direct fallback | SDK заново проверяет EIP-712 eventId и laneId. Несогласованный ответ даёт `READER_EVENT_MISMATCH`. Это не присваивает VALID/FINALIZED и сохраняет согласованную forensic metadata | REQ-PROTO-001/014, REQ-SDK-001/002/018, REQ-SEC-001; BB-022/029 |
| Повтор UI-команды после 5xx | JSON 500/502/504 после фактического commit мог сбросить idempotency key и разрешить новое изменение | Любой 5xx удерживает прежний key и точное тело. Browser regression реально коммитит запись, теряет ответ и получает тот же receipt при одной новой revision | REQ-API-015, REQ-UI-008/019, REQ-APP-008/013/017, REQ-CLOUD-006; BB-049/074–076/078/080–081 |
| Policy storage recovery | Ошибка чтения sessionStorage могла сломать экран; несовместимая запись автоматически удалялась | Новые команды заблокированы до разрешения состояния. Есть повтор чтения и подтверждённый сброс именно прежних повреждённых bytes. Более новая запись не удаляется | REQ-API-015, REQ-UI-005/008/019/020; BB-051 |
| IPv6 в cloud SQL runtime | WHATWG URL сохраняет скобки в IPv6 hostname; они попадали в socket/SNI | Для адреса удаляются URI-скобки, DNS SNI и строгие CA/SAN проверки сохраняются. Ограничения отдельного backup helper описаны в стендовом ТЗ | REQ-CLOUD-003/013; BB-077/082 |
| Пустая завершённая когорта | Общий анализатор мог назвать экономией меньшие расходы на reverted attempts при нуле доставленных событий | Для пустой finalized cohort относительная экономия и сопоставимая разность стоимости остаются `null`, `comparableSlo=false`. Абсолютные расходы, coverage и misses сохранены | REQ-BENCH-004/007/008; BB-063/065–066 |
| Связь replay proof с result | При чтении campaign receipt не проверялось, что `verification.resultSha256` относится к анализируемому result.json | Отсутствующий или чужой digest отклоняется. Новый regression сначала воспроизвёл дефект | REQ-BENCH-005/006; BB-062/063/065 |
| Прикладные metrics | Общие HTTP metrics не закрывали cloud operation class, pool wait, remote commit, provisioning/conflicts и JobDraft inventory/failures | Добавлены bounded counters/gauges/histograms с реальными DB/HTTP наблюдениями, без IDs, DSN и содержимого в labels | REQ-CLOUD-017, REQ-APP-013; BB-054/074–076/078–079/081–082 |

Независимый просмотр новых метрик дополнительно выявил и устранил три ошибки: исключение registry не подменяет исходный provisioning failure; HEAD учитывается как чтение; detach observers в любом порядке не восстанавливает уже закрытую регистрацию. Эти замечания закрыты до code commit, их регрессии входят в последнюю проверку.

DB migrations, dependencies, lockfile, BB-1 wire/schema bytes и frozen исследовательские inputs не изменялись. Полная операционная семантика метрик приведена в [OBSERVABILITY.md](../../../docs/operations/OBSERVABILITY.md). Последний remote COMMIT включает read-only transactions; pool waiting является срезом; HTTP retry counter не равен числу уникальных бизнес-команд; `PUBLISHED` черновика не означает Ethereum FINALIZED.

## Проверки окончательного runtime

Все следующие проверки выполнены после code commit. Журналы и machine records находятся в `checks/`; каждый record содержит команду, начало/конец, exit code, source commit и безопасный subset environment. Во время проверок tracked diff содержал только подготавливаемый `AGENTS.md`; runtime оставался неизменным. [Снимок исходников](runtime-source-manifest.json) содержит SHA-256 823 файлов и позволяет проверить эту границу отдельно от Git hash документации.

| Проверка | Результат | Журнал |
|---|---|---|
| ESLint, TypeScript, полная сборка Next.js и packages | PASS | `checks/lint.log`, `typecheck.log`, `build.log` |
| `pnpm test:unit` | 236 Node.js + 32 Python, PASS, без skips | `checks/unit.log` |
| `pnpm test:integration` | 56 tests, PASS, реальные изолированные PostgreSQL/SQLite | `checks/integration.log` |
| Foundry/Registry | 6 tests PASS, включая 256 fuzz iterations | `checks/contracts.log` |
| Protocol + Solidity vectors | PASS | `checks/protocol-vectors.log` |
| Cloud TLS/RLS | 1/1 PASS, действительный PostgreSQL и отрицательные TLS/role checks | `checks/cloud-rls.log` |
| Cloud BFF и desktop/mobile browser | 1/1 PASS; lost replies 500/502/504, CAS, outage, metrics и HEAD | `checks/cloud-browser.log` |
| Policy BFF/DB/browser | 1/1 PASS; storage read denial/corruption, safe reset и lost activation replay | `checks/policy-browser.log` |
| Release tooling | 10 Python tests PASS | `checks/release-tool-tests.log` |
| Security tooling | 3 Python tests PASS; это тест сканера, не image scan | `checks/security-tool-tests.log` |
| Installed dependency/SBOM inventory | 1/1 PASS | `checks/inventory-tests.log` |

Не суммировать повторные suites, nested subtests и vectors как дополнительные уникальные проверки. RPC fixtures в integration не являются живой EL/CL. Браузерные контексты одного процесса не означают новое наблюдение физического пользовательского стенда.

Дополнительно до общей фиксации выполнены reader/consumer restart, producer draft API, retrieval/recovery operations, publisher и reader suites, 128 scheduler stream-splitting property cases с 4505 selections/layout, benchmark accounting и campaign regressions. Их точные команды, assertions и ограничения сохранены в отчётах исполнителей:

- [Core/SDK/delivery](audit/core_findings.md).
- [Dashboard/cloud/metrics](audit/dashboard_findings.md).
- [Scheduler/research](audit/research_findings.md).
- [Независимый просмотр новых метрик](audit/core_cross_review.md); найденные там замечания закрыты в code commit и указанных выше tests.

## Что остаётся на локальном стенде

| Работа | Что требуется получить | Почему локальный PASS её не заменяет |
|---|---|---|
| G0/G1/G3: окончательная EL/CL и release | Exact image/client/domain/codehash pins, настоящие blob/calldata receipts, independent retrieval и finalized consumer application | В текущей среде нет Docker/Kurtosis. Исторический прогон 2 декабря сохранён, но не назван запуском нового runtime |
| A7/W7 live canonicality | Реализовать управляемый competing-branch driver и выполнить pre-final reorg с сохранением finalized anchor; отдельно подтвердить HALT при противоречии finalized history | Готового live driver в проверенном коде нет. Controlled RPC tests проверяют логику, но не создание настоящей ветви |
| APP/CLOUD целевой установки | HTTPS/Origin, owner/accounts, CRUD/publish, RLS/CAS/outage, повтор команды, backup/credential rotation | Автоматические tests используют отдельные локальные кластеры и тестовые браузеры |
| G4 и image security | Исправить либо заменить уязвимые exact images с воспроизводимыми provenance/SBOM и повторить квалификацию; полный scan без HIGH/CRITICAL/secret findings | Прошлый source-only PASS и тестирование scan tooling не закрывают фактические image findings |
| G5 recovery/archive/DR | Настоящие архивы, stale restore/nonce reconciliation, восстановление до checkpoints, измеренные RPO/RTO и операторский разбор | Успех component tests не гарантирует полноту backup конкретной установки |
| G6 performance | 4 vCPU, 8 GiB, SSD, наблюдаемые cgroup limits; полные admission/scheduler runs и остальные NFR | Текущая среда не является квалифицированным reference host |
| G7 research | Полные 5024 simulation groups, 144 local network arms, calibration/testnet, accounting и независимый повтор | Полная матрица не исполнялась; simulation preflight остановлен недостатком storage |
| G8 handover | Чистая установка финального кандидата, CI/provenance, совместимый rollback/restore, ownership и действительное подписанное решение | Полный release ACCEPT не создаётся автоматически исполнителем |

Свежий diagnostic preflight оценил `estimatedRequiredFreeBytes=10197229809664` при `actualFreeBytes=11891138560`, `estimateIsBound=false`, exit 2 `BLOCKED_RESOURCE`. Это примерно 10.20 TB требуемого свободного места с replay reserve, а не гарантированная верхняя граница. [Исходный результат](resource-preflight/research-full-preflight.json) и [plan](resource-preflight/plan.json) сохранены. Этот промежуточный plan не следует продолжать финальным runtime: на стенде создаётся новый snapshot и новая campaign identity.

144 полных сетевых окна по 2520 секунд дают 100.8 часов только измерительных окон. Это арифметика планирования, не измеренный срок и не длительность simulation. Сокращённый smoke не получает статус полной G7 qualification.

## Происхождение и честность evidence

Исходная история восстановлена из проверенных bundle и итогового пользовательского patch; хеши зафиксированы в [source-origin.json](source-origin.json). Версии и границы среды находятся в [environment.json](environment.json). Итоговые machine records и ранние неуспешные попытки перечислены в [verification.json](verification.json).

Сохранены red regressions аналитики, первый cloud browser test с ошибочным сравнением requestId, неудачные попытки release tests без отдельно установленных `infra/m0` dependencies и отказ CDN Chromium. Исправление окружения не выдаётся за исправление product bug. Первый `docs:check` во время подготовки стендового ТЗ выявил повторное plain-table определение T-NFR IDs; references исправлены, generated specification пересобрана и проверена повторно. Исходный журнал остаётся в пакете.

Общий нормативный scope не сокращён: 314 требований, 137 плановых сценариев, 88 обязательных задач и 9 отдельных P2. Старые карты реализации и квалификации сохранены как исторические. Настоящий комплект уточняет найденные дефекты, локальные результаты и дальнейшие условия; он не присваивает всем требованиям автоматический PASS. Учебные реквизиты, сдача и защита остаются внешними фактами и не входят в новую техническую задачу.
