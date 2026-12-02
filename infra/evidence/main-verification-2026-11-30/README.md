# Итоговые локальные проверки main — 30 ноября 2026 года

Это доказательства конкретных выполненных проверок, а не общий R1 ACCEPT. Файлы результата содержат фактические команды, время, exit codes, SHA-256 логов и inventories исходников до и после исполнения. `baseCommit=8405c0a` обозначает родительский commit рабочей копии: новые изменения на момент прогона ещё не были закоммичены и закреплены собственными hashes.

## Финальные серии

| Серия | Результат | Состав |
|---|---|---|
| [Основная](final-core-1/result.json) | 13/13 PASS | Build, lint, strict types; 201 Node unit и 30 Python unit; 6 contract tests, включая 256 fuzz iterations; protocol vectors; 50 Node integration; actual replacement CLI/BFF/worker; 2 full-backup integration; demo; security/release/course integrity regressions |
| [Браузерная](final-browser-1/result.json) | 6/6 PASS | Jobs CRUD/publication, event content, cloud/TLS, первый администратор, потерянный ответ первоначальной настройки, research workspace |
| [Операторская](../main-operations-2026-11-30/qualification-1/result.json) | 11/11 PASS | Identity, replay, old→new native release, restore, independent Reader, CAS/rescan, CLI/BFF и полный policy browser |
| [Сохранённые учебные артефакты](course-artifact-integrity.json) | Integrity command exit 0 | Проверка прежних DOCX/PPTX и screenshot files; не новая учебная приёмка |

Обе root-серии имеют одинаковый `sourceSha256=92c5e46b3b6a90b0d8114bd35c1b28173b967f123eaae24f1b09af2a4754e2e3` и `sourcesUnchanged=true`. Операторская серия дополнительно фиксирует собственный inventory из 1238 source/runtime files. Эти fingerprints описывают разные явно перечисленные множества, а не конкурирующие hashes одного объекта.

30 Python unit состоят из 7 campaign и 23 analysis cases. Отдельные security (3), release integrity (10) и course integrity (1) regressions в это число не включены. Числа серий не складываются в число уникальных сценариев: часть assertions повторяется на другом интеграционном уровне.

## Среда и границы

- Node 22.21.1, pnpm 10.18.3, PostgreSQL 17.12; каждый database harness создаёт отдельный настоящий TCP/SCRAM cluster.
- Chromium 143.0.7499.0 доступен в окружении; это не закреплённый Playwright Chromium 145. Скриншоты actual browser находятся в `final-browser-1/screenshots/`.
- Foundry 1.7.1 и Solidity 0.8.30; установленный compiler wrapper использует solc-js. Native compiler ELF отдельно не квалифицировался.
- Chain peers в соответствующих native tests — управляемые HTTP fixtures. Эти результаты не означают новую live EL/CL или S3 qualification.
- Пользовательское подтверждение двух машин A (сервер с PostgreSQL) → B (клиент) сохранено отдельно от текущих loopback observations.

Полные scheduler diagnostics, точный logging-only runtime delta и короткие final-runtime smoke находятся в [scheduler dossier](../main-scheduler-2026-11-30/README.md). 25 core и 49 variant research groups с обязательным independent replay, отрицательными финансовыми исходами и full-matrix resource preflight находятся в [research dossier](../main-research-2026-11-30/README.md).

## История и отрицательные результаты

[Индекс prior-checks](prior-checks/index.json) сохраняет ранние прогоны, property/fault/restart проверки и их ограничения. В частности, старый integration failure, исправление TCP portability consumer restart, запрет ptrace для WAL fsync fault injection, отсутствие Docker/EL+CL и отказ native MinIO из-за netlink остаются доступными. Они не переписаны в PASS и не скрыты успешной итоговой серией.

Полная нормативная приёмка, security images, reference-host G6, full G7 и независимый trusted reviewer перечислены в [общем R1 реестре](../../../R1_STATUS.md). `SHA256SUMS` закрепляет все файлы этого каталога, кроме самого checksum manifest.
