# Повторная проверка BlobBus — 30.11.2026

Код приложения: `8144a815a976e7931c9d5f62ddc146417e01d7dd`, ветка `coursework/operations-desk`. Production Next Build ID: `dFh3BbK3OSr8y_vZtCWkF`. Следующий коммит `46e0873` уточняет только однострочный selector сообщения в reader browser test; эти точные байты использованы в его успешном финальном прогоне. Последующие коммиты добавляют документы и свидетельства.

## Наблюдаемый результат

| Проверка | Результат |
| --- | --- |
| ESLint / TypeScript / production build | PASS |
| Модульные и регрессионные тесты | 161 PASS, 0 FAIL |
| Контрактные тесты | 6 PASS, 256 fuzz-повторов |
| Python-анализ | 22 PASS |
| Документация и замороженные входы | PASS; 314 требований, 137 тестовых сценариев, 97 backlog items |
| Jobs browser | PASS: создание пользователя, файл/хеш, CRUD, повторное чтение, 409, удаление, публикация с потерей ответа, четыре выбираемых этапа, exports, мобильная ширина |
| Исследовательский browser | PASS: реальный BFF/worker/replay, сохранение и закреплённый JSON, scope isolation, исполняемая модель |
| Reader browser | PASS: реальные PG/SQLite/BFF/reader/KZG, синтетические chain observations, metadata/content grants, страницы, lane, DLQ/replay, retrieval/recovery |
| Первоначальный owner | API PASS и два browser PASS: обычный login и потеря ответа создания; один owner, grants opt-in, мобильная форма |
| Общая PostgreSQL | PASS: отдельные БД, TLS/RLS, два browser contexts, CAS, replay/outage, применение saved EVENTS view, запреты чужого app |
| Policy browser | PASS_SUBSET: до миграции reader, без последующего native recovery и следующего за ним хвоста role/scope-revocation |
| Чистая копия | PASS: отдельный clone `8144a81`, offline frozen install, полная сборка workspace |

Полный R1 остаётся BLOCKED по открытым квалификационным действиям; отдельные успешные строки этой таблицы не превращаются в прохождение всех G0–G8.

## Состав

- [verification.json](verification.json) — единый реестр, версии, исходники, результаты и открытые условия.
- [source-files-sha256.json](source-files-sha256.json) — fingerprint инженерных файлов. Frozen protocol дополнительно проверен штатным `SHA256SUMS`.
- `*.check.json`, `*.log` — фактические команды, статусы и журналы основного прогона.
- [bootstrap-cloud-policy-audit.json](bootstrap-cloud-policy-audit.json), `setup/`, `setup-lost-response/`, `cloud/`, `policy/` — целевые сценарии создания owner и общей БД.
- `jobs/`, `research/`, `reader/`, `course/` — текущие наблюдения и синтетические иллюстрации пользовательских сценариев. Старый диагностический `method-failure.png` в финальный набор не включён.
- `harness/` — точные адаптеры проверочной среды, а не замена штатных способов запуска.

## Границы

Вычисления и запросы действительно исполнялись. Для browser/reader использовались синтетические задания и сетевые наблюдения; исследование использует объявленную модель. Свежая финальная публикация в живой EL/CL и оплата транзакций здесь не выполнялись. Исторический сетевой результат сохранён отдельно в прежнем evidence и не приписывается текущей дате.

PostgreSQL 17.12 собрана из проверенного исходника и запущена в одноразовых loopback TCP-кластерах, поскольку Unix sockets в host недоступны. Test loader меняет только привязки временных файлов/CA/портов. TLS, RLS, Origin, session, CSRF, scopes и crypto assertions не отключались. `NODE_NO_WARNINGS=1` подавляет экспериментальные предупреждения host proxy/loader, которые иначе загрязняют структурированный stderr CLI; ошибки приложения не подавляются.

Chromium 143.0.7499.0 используется с Playwright 1.58.2. Pinned Chromium 145 не квалифицирован. Docker отсутствует, поэтому полный Compose lifecycle через `make setup/up/down` не объявляется пройденным. Управляющий канал launcher проверен настоящими loopback HTTP-запросами.

G6 требует эталонного performance-стенда; G7 — полной frozen кампании. Двухмашинная топология A=server+PostgreSQL, B=client принята по указанию пользователя. Его прежний запуск имеет статус USER_CONFIRMED; два новых browser contexts одного host не названы двумя физическими машинами.

Абсолютные пути в raw logs и harness сохраняют параметры наблюдённого запуска. Для обычной установки использовать корневой Makefile и `infra/profiles/README.md`, а не переносить audit helper поверх product scripts.
