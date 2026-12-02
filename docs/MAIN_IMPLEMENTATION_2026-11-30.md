# Основная ветка BlobBus: реализация, проверка и оставшиеся условия R1

Дата: 30 ноября 2026 года. Рабочая ветка — `main`. Это инженерный отчёт о фактическом коде и выполненных проверках. Он не заменяет нормативное ТЗ, независимую подписанную приёмку или учебную пояснительную записку.

## 1. Результат и границы

Обнаруженные при аудите исправимые пробелы реализации закрыты. Основная ветка включает работающий прикладной интерфейс курсовой, исправленный полный планировщик, возобновляемое исследование, сетевые comparator-механизмы, operator CLI, защищённую наблюдаемость, полное восстановление и репетицию обновления. Изменения проверены на настоящих локальных PostgreSQL/SQLite, через HTTP/BFF/CLI и браузер.

**Полный R1 ещё не принят.** Недоступные либо непройденные условия сохранены явно: живая EL/CL/S3 квалификация, эталонный хост, полная исследовательская матрица, блокирующие findings контейнеров и внешняя доверенная приёмка. Код, локальный PASS, исторический сетевой результат и внешний факт имеют разные статусы.

Сохранена ветка `coursework/operations-desk` на `4f5266fbf47dc482988b6b5f3cfca4c20089f26e`. Её отчёт, презентация и исходные свидетельства не обновляются задним числом результатами новой main. Исходная main восстановлена по настоящим refs пользовательского архива; происхождение находится в [branch-origin.json](../infra/evidence/main-continuation-2026-11-30/branch-origin.json).

Полный состав проверен по 88 обязательным задачам и 314 нормативным требованиям. P2 BB-201–209 остаётся отдельно отложенным объёмом исходного ТЗ. [Реестр задач](../R1_STATUS.md), [машиночитаемые статусы](../infra/evidence/main-continuation-2026-11-30/work-items.json), [карта реализации](../infra/evidence/main-continuation-2026-11-30/implementation-map.json) и [обратная трассировка](../infra/evidence/main-continuation-2026-11-30/requirement-trace.json) позволяют проверить каждый пункт. Обратная трассировка сама не присваивает требованию PASS.

## 2. Планировщик и долговременная очередь

SQL discovery теперь распределяет выборку по производителям. Разделение одного producer на множество streams не скрывает соседних производителей и не добавляет ему квант DRR. Проверены split/unsplit варианты, несколько производителей с различными весами и пересечение границы страницы в 128 производителей. Cursor продолжает обход с фактически следующего производителя; ограниченная страница не считается новым раундом обслуживания.

Обход раскрывает ограниченное количество голов потоков и кандидатов. Запрос для отложенной головы использует индексированный поиск, а не длинный агрегат по очереди. Сохраняются credits, round, cursor, deadline propagation, минимальная normal reserve и byte buckets срочного класса. Пустой план, WAIT или проигрыш CAS не списывают обслуживание повторно.

Новый regression BB-046 проверяет настоящий PostgreSQL и новый процесс: concurrent duplicate списывает tokens один раз; отдельные floods достигают producer/global limits; обычный класс продолжает работать при исчерпанной срочной квоте; restart не сбрасывает ограничения; частичный refill недостаточен, полный ограничен одним burst, обратное движение часов не создаёт лишний бюджет.

В исследовательских baseline-планировщиках исправлены два существенных дефекта. Prefix одной lane останавливается на первой delayed/non-QUEUED записи и не перескакивает к потомку. Ограничение выборки согласовано с `MAX_RECORDS=256` и точным ABI cap; прежний искусственный предел 128 больше не обрезает допустимый пакет. Проверены 181 настоящее admitted событие, пакет из 180 записей размером 126944 ABI bytes, frozen W4 с 119 heads для всех восьми алгоритмов и отдельный 400-head stress. Последний не выдаётся за исходную W4 матрицу.

Реализация: `packages/scheduler`, `apps/publisher/src/{producer-discovery,queue-plan,fair-state,research-comparator,discovery-metrics}.ts`. [Подробный аудит и доказательства](../infra/evidence/main-scheduler-2026-11-30/README.md).

## 3. Исследование и достоверность сравнения

Исполняемый workflow проходит training → sealing selection → held-out → independent replay → immutable receipt → analysis. Кампания регенерирует точную матрицу, проверяет runtime/lockfile pins и сохраняет незавершённые попытки. Подмена журнала, selection либо сборки отклоняется. Совпавшие default/selected параметры имеют явную ссылку на один результат; отличающиеся исполняются отдельно. Добавлена совместимость selected journal suffix как в Python export, так и в Node analysis API.

Сохранены исходные frozen protocol bytes. Экспорт прежних опубликованных benchmark ZIP воспроизводит прежние SHA-256; новые portable экспорты используют отдельный актуальный путь. Исправление не переписало старые артефакты в новый формат.

Для приватного B0–B7 сравнения используется общий production admission, codec, KZG, gas estimation, nonce/budget ledger и signing. Profile привязывается к disposable context; смена algorithm/runtime/payer после привязки отклоняется. Нормализованный SQLite journal хранит immutable inputs, outcomes, UNKNOWN, receipts и progress отдельно, поэтому каждый запрос не перезаписывает весь workload. Worker сохраняет исходный горизонт, generation fencing и курсоры подготовки/возобновления.

Incremental observer читает новые блоки и страницы Reader, сохраняет canonical/finality anchors и обрабатывает reorg атомарно с journal. Поздний duplicate не переносит исходное событие из warmup в steady cohort: используется первое предложение. Auditor проверяет уникальность canonical transactions, точную неотрицательную арифметику расходов, membership событий и ссылку finalized результата на успешную finalized receipt. W6 сохраняет реальные неправильные запросы; W7 имеет loopback proxy и закреплённый controller для наблюдаемого отказа, потери ответа после принятия и reorg. Наличие этих механизмов не означает состоявшуюся live campaign.

Свежий core slice содержит 5 training и 20 held-out групп, только одну из 150 нормативных core-ячеек. Все 25 групп проверены. В этом срезе финансовые обязательства остаются `UNRESOLVED`: исходные 600 секунд drain короче ожидания финальности frozen модели. Ни для одного из восьми методов не получена eligible training configuration; defaults использованы явно, без объявления их улучшенными подбором. Денежная экономия и денежные интервалы не определены.

Отдельный diagnostic variant run исполняет все 49 строк и 24 experiment IDs в объявленном ограниченном scope. Полный план содержит 5024 группы; его preflight сохраняет `BLOCKED_RESOURCE`, фактическое свободное место и оценку хранения с `estimateIsBound=false`. Уменьшенный срез не переименован в полный G7.

[Итог исследования и точные hashes](RESEARCH_R1_STATUS_2026-11-30.md) · [Исполнение кампаний](../apps/benchmark-runner/CAMPAIGNS.md) · [Приватное сетевое сравнение](../apps/benchmark-runner/NETWORK_COMPARISON.md).

## 4. Операции, nonce и безопасное продолжение

Operator CLI выполняет реальные status/diagnostics, pause/resume, attempt inspect/reconcile, policy activation, credential revoke, Reader rescan/GAP, archive retry, backup/restore и независимый rebuild. Команды используют текущую авторизацию BFF, CSRF, actor/app binding, revision CAS, устойчивый idempotency intent и проверяемые receipts. План не является разрешением обойти актуальные права.

RB-02 получил полный путь fee-only replacement: preview сохраняет исходную попытку, nonce, caps, budget/policy revisions, quote/head и срок действия. Apply перепроверяет все условия под sender lease. Новая PREPARED generation, разница reserve и completion receipt фиксируются одной транзакцией. Исходные gasLimit, destination, value, payload/blob, event set и signed bytes сохраняются; старые hashes lineage не удаляются. UNKNOWN, устаревшая quote, policy/budget conflict и недостаток средств остаются явными препятствиями.

Проверен именно CLI → BFF → SDK → publisher worker → PostgreSQL, включая конкурентные идемпотентные запросы, отозванную сессию, чужой app, stale revisions и подменённый plan. PREPARED означает сохранённую новую попытку; подтверждение цепью показывается отдельно. Стандартный fee bump не является гарантией принятия узлом с неизвестной custom txpool policy.

[Operator CLI](operations/OPERATOR_CLI.md) · [Nonce/replacement](operations/NONCE_REPLACEMENT.md) · [Runbooks RB-01–RB-14](15_RUNBOOKS.md).

## 5. Резервная копия и независимое восстановление

Полный backup охватывает publisher/reader/control PostgreSQL, две локальные SQLite, закреплённую конфигурацию и все защищённые raw blob references. Snapshot PostgreSQL согласуется через writer barrier; длительное копирование blob выполняется после освобождения блокировки. Encrypted bundle проверяет SHA-256, AES-GCM, immutable inventory и KZG. Failures не публикуются как готовая резервная копия.

Restore создаёт новый target, сохраняет исторический append-only migration ledger и сообщает `migrationRequirements`. Он оставляет остановленный кластер с deny-all доступом. Существующий target не перезаписывается; потерянная operation receipt приводит к расследованию, а не повторной разрушительной операции.

Дополнительная проверка восстанавливает producer history через настоящий `ProducerStore` и consumer business projection через настоящий handler в отдельных SQLite. Проверяются signatures/digests, contiguous outbox/inbox, lane heads, business state, signed checkpoint bounds и соответствие Reader ACK/localCommitId. Уже применённый consumer prefix может опережать подтверждённый ACK только как явно перечисленная безопасная redelivery. Reader-ahead, unsettled external effects и неизвестные producer direct families не маскируются успешным результатом.

Независимый Reader rebuild создаёт отдельный Reader-only PostgreSQL без publisher/control namespaces, использует ограниченную runtime role и обычную scan/retrieve/verify/project/checkpoint pipeline. Результат содержит canonical range либо requested signed prefixes. Без checkpoint set значение `signedPrefixCompleteness=NOT_VERIFIED` сохраняется даже при успешном range scan. Streaming compare записывает полный ADDED/REMOVED/CHANGED diff; ограничивается только отображаемая выборка.

[Полный backup](operations/FULL_BACKUP.md) · [Reader recovery](operations/READER_RECOVERY.md) · [Финальная native qualification](../infra/evidence/main-operations-2026-11-30/README.md).

## 6. Репетиция обновления и наблюдаемость

Native release-transition exercise использует закреплённые исторические модули `78ee25a`, настоящие старые HTTP/dispatch процессы, текущее приложение и реальные PostgreSQL/CLI/BFF. HTTP fixture принимает signed bytes и обрывает ответ: сохраняется UNKNOWN. Затем выполняются pause, encrypted backup, independent restore, append-only upgrade и отказ старого binary на несовместимой схеме. Новый runtime выполняет reconciliation и guarded resume.

Подтверждены один send, прежний nonce 0, следующий nonce 1, неизменные signed bytes/IDs и сохранённые старые ledger entries. Старые modules используют текущие исправленные внешние зависимости; отличия Fastify/AJV раскрыты в отчёте. Controlled HTTP peer не выдаётся за настоящий Ethereum client.

В этом же упражнении production `/metrics` требует авторизацию, показывает `UNKNOWN_NONCE`, затем снимает тревогу после реального CLI reconciliation. Добавлены bounded labels, предел cardinality, structured redacted logs, W3C trace context, backup-age/availability/finality/GAP/nonce alerts и Prometheus examples. Неудачный scrape даёт ошибку, а отсутствие наблюдения не превращается в здоровый ноль.

Исправлен подтверждённый дефект sink: ошибка обработчика логирования больше не меняет результат успешной операции и не подменяет исходную бизнес-ошибку. Строгая проверка контекста сохранена. [Наблюдаемость](operations/OBSERVABILITY.md) · [Обновление и откат](operations/RELEASE_TRANSITION.md).

## 7. Фактические проверки

Основная сводная серия выполнена с неизменными исходниками до/после: [final-core-1/result.json](../infra/evidence/main-verification-2026-11-30/final-core-1/result.json). Все 13 команд завершились exit 0.

| Область | Подтверждённый результат |
|---|---|
| Сборка, strict typecheck, ESLint | PASS всего workspace |
| Unit | 201 Node tests и 30 Python tests, включая selected/export/network regressions |
| Integration | 50 Node tests на отдельных настоящих PostgreSQL/SQLite fixtures |
| Contracts | 6 Foundry tests, включая 256 fuzz iterations; ABI и reference vectors согласованы |
| Replacement | Actual CLI/BFF/SDK/worker/PG, concurrency, immutable lineage, negative authorization и plan integrity PASS |
| Full backup | Полные verify/restore, raw blob protection и concurrent-writer snapshot assertions PASS |
| Demo | Реальный CRUD/publish и resume после потерянного ответа PASS |
| Security/release/course regression checks | 3 / 10 / 1 Python tests PASS; это не общий security или academic acceptance |
| Финальный source security scan | Trivy 0.76.2, 305 packages, 0 vulnerability findings и 0 secret findings; source inventory и база неизменны во время проверки |
| Browser | 6 полных suites PASS: Jobs, event content, shared workspace, первый администратор, потерянный setup response, research |
| Operator/recovery | 11/11 PASS на неизменном составе 1238 source/runtime files; полный policy browser включён |
| Property series | Шесть seeded серий сохранены; consumer state exercise содержит 1000 действий |

[Browser result и screenshots](../infra/evidence/main-verification-2026-11-30/final-browser-1/result.json). Выполнены desktop/mobile journeys; визуально проверены основные экраны очереди и стадий доставки. Использован доступный Chromium 143.0.7499.0. Его результат не называется квалификацией Chromium 145, закреплённого Playwright.

[Финальный полный security scan](../infra/evidence/main-security-2026-11-30/final-main-all-1/result.json) сохраняет source PASS отдельно от container FAILED/BLOCKED. Зафиксированы 441/75/145/9 HIGH/CRITICAL package/location findings в MinIO/Geth/PostgreSQL/Lighthouse и недоступный genesis-generator image. Копирование самого отчёта в Git происходит после scan; его исходный inventory не переименован в inventory будущего commit.

Сохранены и первоначальные отрицательные запуски: обнаруженная несовместимость historical export pin, исправленная TCP portability consumer restart и системные prerequisite failures. Они находятся в [prior-checks](../infra/evidence/main-verification-2026-11-30/prior-checks/index.json), а не удалены из истории.

### Производительность: точная привязка к runtime

| Полный diagnostic run | Результат |
|---|---|
| Scheduler: 100000 настоящих signed admissions, 600 полных тактов | p95 75.655102 ms при target 100 ms; максимум 523 access-method tuples и 159 кандидатов; все persisted plans replayed |
| Scheduler process memory | Heap максимум 80.09 MiB, RSS 262.81 MiB |
| HTTP admission: 60 s warmup + 600 s measurement | 61440/61440 новых ACCEPTED, 102.4 events/s, server p95 6.538539 ms при target 250 ms |
| Admission completeness | 0 rejected, 0 unissued; все 67584 receipts с warmup совпали с предложенными IDs |

Оба полных измерения привязаны к runtime `eebc018facab8316050302ff20de7c7c5ce99989273c5d2e57acc0d0556aa35d`. После них изменён ровно один compiled файл из 191 — защита throwing logging sink. Сохранены старые bytes, diff и call-path audit: этот sink не вызывается в измерительных harnesses с отключённой tracing. Полные результаты не переименованы в измерения нового hash.

Финальный runtime — `a1a310f14b760b06b6489db0b3f0d510ddcc9387e687af3216b78a642fc98ee8`. На нём отдельные функциональные smoke сохранили 704 HTTP receipts и проверили scheduler replay/reservation для 400 событий/4 cold ticks. Cold-smoke p95 130.182 ms также сохранён; этот короткий запуск не закрывает 600-tick performance gate. [Точный delta и final verification](../infra/evidence/main-scheduler-2026-11-30/final-runtime-verification.json).

Host имеет 9 наблюдаемых CPU; PostgreSQL полного запуска размещён на tmpfs, cgroup/SSD не подтверждены. Поэтому G6 reference-host acceptance остаётся BLOCKED. Счётчик discovery относится к access-method tuples; он не измеряет физические страницы или все внутренние B-tree comparisons.

## 8. Оставшиеся условия

| Условие | Фактическая причина и следующий шаг |
|---|---|
| Fresh EL/CL qualification | Нет Docker/приватного EL/CL стенда. На доступном стенде повторить M0, оба транспорта, UNKNOWN/reorg/finality и installed-release E2E. Исторические observations сохранены отдельно. |
| S3 qualification | Native MinIO не запускается: netlink `operation not permitted`; Docker также отсутствует. Нужны настоящий S3 backend и прежние conditional-write/outage/corruption/restore сценарии. |
| WAL fsync fault injection | `ptrace/PTRACE_TRACEME` запрещён окружением. Тест сохранён без обхода; остальные доступные crash/restart assertions выполнялись отдельно. |
| Reference-host NFR/DR | Нужен подтверждённый 4 vCPU / 8 GiB / SSD host и штатные полные NFR/DR команды. Текущие diagnostic результаты не изменяют нормативные thresholds. |
| Full G7 | Полная матрица превышает доступный диск; нужны ресурсы, gas calibration/live arms и независимое воспроизведение. В текущем slice экономия не определена. |
| Container security | Точные прежние digests и проверенные кандидаты имеют HIGH/CRITICAL findings; один registry input недоступен. Исправить/собрать образы, повторить scanner и затем настоящую client/fork qualification. |
| External release/academic facts | Trusted ACCEPT, owner handoff, реквизиты, репетиция, подача и защита не создаются автоматически исполнителем. |

Согласованная владельцем двухмашинная схема A (сервер и PostgreSQL) → B (клиент) принята. Третья машина и обязательный hosted provider не требуются. Это пользовательское свидетельство прежнего запуска, не новое физическое наблюдение текущей main.

## 9. Запуск и передача

Основные команды сохранены: `make setup`, `make start`, `make setup-code`, `make stop`, `make down`, `make check`, `make test`, `make demo`. Обычная остановка сохраняет данные. `pnpm ops` собирает необходимые Reader/Producer/Consumer dependencies перед запуском CLI; setup первого owner защищён серверным ключом, rate limit и текущим отсутствием owner. Публичная самостоятельная регистрация не добавлена.

Отдельные рабочие руководства содержат точные форматы приватных файлов, prerequisites и допустимые результаты. `demo:run --scenario outbox` подтверждает локальную долговременную публикацию; `happy-path` требует настоящего сквозного стека и независимого consumer outcome.

Полный source ZIP содержит Git tree с историей evidence и учебным комплектом; Git bundle сохраняет коммиты. Standalone runtime candidate содержит собственный `release.json`, build inventory, configuration, migrations, SBOM/licenses и явно перечисленные инженерные evidence. Academic entries имеют `sourceRevision=4f5266f`/`sourceBundle=preserved-coursework`. Точная привязка чистой сборки и окончательной проверки candidate фиксируется в сопроводительном delivery record; integrity-only не является подписанным R1 ACCEPT.

## 10. Проверка поставляемого кандидата

Из commit `c0f64e49fe51b77e957face29f78cdd66ce7a39c` выполнены чистая offline сборка и отдельная установка без Git history. Сборщик повторно установил оба frozen lockfile, собрал приложения, проверил реальный signature backend, переносимость Benchmark Lab exports, protocol vectors, контракт, SBOM и миграции в новых PostgreSQL/SQLite. Состав кандидата — 2151 files; verifier вернул `INTEGRITY_VERIFIED`.

На отдельной установке прошли actual production Next/BFF browser для desktop/mobile (44.138 s) и два full-backup/restore tests (10.414 s). Все 2138 установленных source/build files совпали с manifest до install, после него и после обоих exercises. [Полный dossier](../infra/evidence/main-release-2026-11-30/README.md).

| Пин | Значение |
|---|---|
| Candidate source commit | `c0f64e49fe51b77e957face29f78cdd66ce7a39c` |
| `release.json` SHA-256 | `221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7` |
| Build SHA-256 | `c43849313086116155562f2ee6b7ced16adb9fe6223421b6de266b7c206d8894` |

Все 191 files финального NFR runtime `a1a310f…` также совпали с чистой сборкой. Это подтверждает происхождение поставляемого кода; полномасштабные timings сохраняют прежний measurement hash и ограничения reference host.

Последующий commit содержит этот отчёт, результаты установки и обновлённый список evidence. Runtime, dependencies, tests и нормативные требования после сборки не менялись. Source ZIP и Git bundle включают дополнительный документальный commit; бинарный кандидат закреплён за `c0f64e49`. Архивы снабжены отдельным `DELIVERY.json` и SHA256SUMS; Git bundle проверяется самостоятельным clone/fsck, source ZIP — сравнением каждого blob с Git, candidate archive — сравнением bytes с проверенным каталогом.

Общий R1 verifier корректно возвращает `BLOCKED`/exit 6: CI fixture profile не заменяет live deployment, отсутствуют trusted acceptance dossier/pin/signers. Автоматическая чистая установка на том же host не закрывает независимое воспроизведение другим инженером. Компилятор — Solidity 0.8.30 через solc-js wrapper; отдельно native ELF не квалифицировался.
