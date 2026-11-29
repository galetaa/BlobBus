# Проверка обновления программной реализации, 29.11.2026

Это свидетельства проверки изменений ветки `coursework/operations-desk`. Исходный код проверен на commit `9b74ec9585e9c0b494ca402556701d0977522211`, production Next build `LdhGG4JEMQoUJJC_7sRei`. Последующий commit добавляет только техническую документацию и evidence. Полная приёмка R1 **не объявляется**: G6/G7 и перечисленные ниже проверки окружения остаются открытыми. Учебный отчёт и презентация здесь не проверялись.

## Как читать результаты

- `verification.json` — команды, статусы процессов, состав тестов, привязка к исходникам, границы и ограничения.
- `logs/` — неизменённые stdout/stderr выполненных команд, включая неуспешный Docker launcher и устранённую ошибку cloud UI.
- `observations/` — исходные машинные записи исполнителей, исследовательский JSON из браузера и диагностика среды.
- `harness/` — точные audit-only адаптеры среды и orchestration scripts. Они сохраняют абсолютные пути того запуска и являются свидетельствами выполнения, а не новым штатным launcher проекта.
- `source-files-sha256.json` — SHA-256 650 tracked application/package/contract/script/CI/runtime/test файлов. Документация и evidence исключены; digest повторно сверен после итоговых тестов.
- `SHA256SUMS` — контрольные суммы файлов данного комплекта, кроме самого SHA256SUMS.

`status: BLOCKED` в верхнем объекте означает незавершённую полную приёмку R1. Это не заменяет покомпонентные результаты. `observedProcessStatus: FAIL` у `test:dev` сохранён; оценка причины `BLOCKED_ENVIRONMENT` не превращает этот процесс в PASS.

## Что прошло на итоговом коде

| Проверка | Наблюдение |
|---|---|
| ESLint, TypeScript, production build | PASS |
| Unit/property/regression | 147 / 147 PASS |
| Solidity/Foundry | 6 / 6 PASS, fuzz 256, ABI check |
| Python analysis | 22 / 22 PASS |
| Jobs/method browser | PASS: действующий UI CRUD/publication, сравнение B7, полный набор политик, клавиатура, persistent context, мобильная ширина 360 px, сетевые состояния |
| Policy browser subset | PASS только до reader migration: Links/Back/Forward/reload/refresh, отмена и подтверждение ухода, сохранение без лишнего диалога |
| Research API + browser | PASS: READY → START → COMPLETED → VERIFIED, точная стоимость, закреплённый JSON download, Content-Digest, RBAC, восстановление повреждённой локальной команды |
| docs:check | PASS: 314 REQ, 137 T, 97 BB |
| course:check --integrity-only | PASS проверки целостности исторических артефактов; это не приёмка курсовой |
| Frozen inputs | 11 / 11 SHA-256 совпадают |

Дополнительные component logs подтверждают SQL/TLS schema compatibility, replay после DELETE, RLS isolation, auth/CSRF/password lifecycle, cloud outage/stale/support diagnostics и 16 network runner/adapter tests. Эти запуски сделаны до финального code commit; отдельный immutable snapshot для каждого из них не записывался. Не приписываем им более точную привязку к HEAD, чем действительно сохранилось.

Первый cloud browser проход обнаружил неоднозначный одинаковый текст ошибки GET и mutation. Исправлена формулировка GET о недоступных актуальных данных; повторный прогон PASS. Оба лога сохранены. Диагностические строки `CLOUD_CONNECTION_LOST` в успешном логе соответствуют намеренно внесённому outage.

## Исследовательский результат

`observations/research-browser-evidence.json` записывает реальный Chromium/BFF/PostgreSQL/detached-worker проход W1-01, seed 1, medium, pseudorandom, B7/reference. Данные имеют **SIMULATED_EXOGENOUS**, а не OBSERVED_NETWORK. Процесс и экспорт настоящие; сетевые события и их метрики моделируются.

Проверены совпадение строковой стоимости с JSON, реальные байты скачивания и Content-Digest, 409 при неверном SHA-256, 404 другому исследователю, 403 viewer при mutation. Восстановление повреждённой записи sessionStorage сохраняет запись при отмене, удаляет только наблюдённые повреждённые bytes после подтверждения и вызывает **0 HTTP mutations**. Это не отмена серверного запуска. Поле `ResearchReport.replayStatus` не заменяет `ResearchRunView.verification`; evidence содержит фактический `VERIFIED` отдельно.

## Среда и ограничения

Node 22.21.1, pnpm 10.18.3, PostgreSQL 17.12, Foundry 1.7.1, Solc 0.8.30, Playwright 1.58.2, Chromium **143.0.7499.0**. Pinned Chromium 145 здесь не квалифицирован.

PostgreSQL — реальные disposable loopback TCP-кластеры. Операционная среда запрещает Unix sockets; adapter исправляет тестовые предположения о пути к CA и TCP port. Продуктовые auth, RLS и TLS проверки не отключены. Эти isolated тесты не являются новым подтверждением двух физических машин.

`test:dev` завершился exit 1 на `infra:up`. Docker executable отсутствует; doctor вернул exit 4 и DEPENDENCY_UNAVAILABLE для compose/dockerEngine. Полный Docker launcher **BLOCKED_ENVIRONMENT**. `environment-blockers.json` честно отмечает, что сохранены переписанные поля наблюдённого doctor response, а не его raw stdout.

`policy-ui-subset-loader.mjs` добавляет ранний return ровно перед `await migrateStore(owner, 'reader')`. Исходный тест в репозитории сохранён целиком. Native PostgreSQL backup/restore требует Unix sockets и здесь заблокирован; reader migration и все последующие шаги этого suite не получают PASS от subset.

G6: диагностические 400 событий / 40 ticks и CPU profiles находятся в соседнем `coursework-scheduler-2026-11-29`. Полный нормативный 100 000 / 600 на 4 vCPU / 8 GiB / SSD не запускался. Устойчивое ускорение кандидата не доказано, экспериментальные изменения отменены. G7: полный frozen training/held-out campaign не запускался. Наличие исполняемых W6/W7 и каталога не закрывает всю статистическую программу.

LOCAL_EL_CL/TESTNET: реализованы server runner, live preflight и UI; настоящая отдельная сеть/testnet в этой проверке не запускалась. HTTP fixture/SQLite тесты подтверждают соответствующие контракты, а не расход и финальность внешней сети.

Двухмашинный стенд принят по подтверждению владельца: **A = сервер + настоящая PostgreSQL; B = клиент**. Managed provider/Supabase/третья машина не обязательны. Источник USER_CONFIRMED сохранён отдельно; прежнее `physicalDevices:1` не изменялось.

## Повторение

На подготовленном штатном стенде использовать root scripts из `package.json`: `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test:unit`, `pnpm test:contracts`, а также `pnpm --filter @blobbus/dashboard test:research-browser`. Полные DB/browser/recovery/network команды и секреты задаются штатными runbooks; audit harness не следует переносить поверх production helpers.

Из корня этого evidence-каталога `sha256sum -c SHA256SUMS` проверяет комплект. Замороженные исследовательские входы сверяются отдельно из корня проекта: `sha256sum -c apps/benchmark-runner/protocol/SHA256SUMS`.

Raw logs, harness snapshots и диагностические patches сохраняют исходные пробелы и пустые строки. Проверка whitespace для исходников и документации исключает только эти дословные артефакты; их байты защищены SHA-256.
