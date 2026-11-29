# Почему policy browser suite остановился на POSTGRES_CAPTURE_FAILED

Дата: 2026-11-29. Репозиторий не изменён. Вердикт: **BLOCKED из-за несовместимости транспорта текущей среды с намеренно Unix-only local recovery helper; это не подтверждённый дефект продукта.**

## Фактический путь

`audit/logs/policy_browser.log` показывает, что suite `Migrated policy, live admissions, scoped current-policy API and mobile browser` остановился после примерно 17,5 секунды на `recovery-cli.ts postgres drill`.

Этот конкретный вызов находится в `apps/dashboard/test/policy-browser.mjs:790`. Он передаёт `env: { ...process.env, PGUSER: 'bb_test_migrator' }` (`:791`). Следовательно, PGPORT в этом вызове **не теряется**. `packages/ops/test/drill-qualification.mjs` с его собственным whitelist здесь не участвует.

Далее:

1. `packages/ops/src/recovery-cli.ts:38` вызывает `drillPostgres('postgres')`.
2. `packages/ops/src/postgres-recovery.ts:191` вызывает `capture()`.
3. `packages/ops/src/postgres-recovery.ts:45` запускает `infra/recovery/pg-native.sh capture ... postgres`.
4. `infra/recovery/pg-native.sh:36` корректно передаёт PGPORT в очищенное окружение source commands.
5. **`infra/recovery/pg-native.sh:41` требует `[[ $PGHOST = /* ]]` для store=postgres** — источник должен быть локальным Unix socket.
6. Audit-only fixture `audit/tools/postgres-tcp.sh` устанавливает PGHOST=127.0.0.1, потому что ОС запрещает создание Unix sockets. Это значение не проходит guard.
7. `set -e` завершает native helper до SOURCE_TX/pg_dump; `postgres-recovery.ts:51` заменяет подробность на безопасное `POSTGRES_CAPTURE_FAILED`.

Ветка store=cloud намеренно другая: hostname + CA + passfile и verify-full (`pg-native.sh:37`). Нельзя подменять ей локальную backup-команду: набор schemas и роль отличаются.

## Дополнительное подтверждение без БД

Неизменённый native helper запущен с явным чистым окружением PGHOST=127.0.0.1, корректными именами тестовой БД/пользователя и syntactically valid PGPORT. Временный пустой stage удалён после проверки.

- Выход: 1.
- Последний проверенный guard: `[[ 127.0.0.1 = /* ]]`.
- SOURCE_TX не запускался.
- pg_dump не запускался.
- Соединения с БД не было.

Артефакты: `audit/notes/policy-capture-env-result.json`, `audit/notes/policy-capture-env-trace.log`.

## Что это означает для приёмки

Нельзя записывать этот failure как ошибку policy UI, SQL-ролей, migration state, snapshot export или потери PGPORT. Он воспроизводится до любой попытки SQL подключения.

Нельзя и объявлять весь исходный suite PASS: код после failing drill ещё не исполнен. Допустимо отметить, что UI/API assertions до вызова drill не сообщили ошибок, а полный suite заблокирован средой. Для отдельной проверки оставшегося UI возможен честно обозначенный narrower audit harness, в котором отсутствует native recovery этап; его результат не заменяет recovery qualification.

Даже обход одного capture guard не сделал бы полный restore возможным в неизменённом виде. Native restore создаёт **свой отдельный кластер только на Unix socket** (`infra/recovery/pg-native.sh:75`, `:83`), который здесь также не запустится. Поэтому подстановка test DSN/CA directory в loader не решает native recovery ограничение.

Предпочтительный способ полной проверки — среда с поддержкой Unix-domain sockets, соответствующая штатному runbook. Временная transport adaptation native helper дала бы результат только адаптированного harness и должна быть явно отделена от проверки исходного recovery executable.
