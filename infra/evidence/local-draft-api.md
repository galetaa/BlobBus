# Локальный каталог заданий

28 ноября 2026 года код `d3a5b18` прошёл проверки приватного API demo-producer, локальной SQLite и control PostgreSQL. Интеграционный тест запускал Fastify на loopback, создавал отдельный PostgreSQL-кластер с разными ролями и обращался к каталогу по HTTP. Для проверки прав тест выдавал временные сессии двум пользователям непосредственно в control DB. Браузерный вход и интерфейс Jobs остаются отдельными этапами приёмки. [HTTP-тест](../../apps/demo-producer/test/integration/draft-api.test.mjs) · [Контракт](../../docs/24_LOCAL_CRUD_AND_CLOUD.md)

| Задача и требования | Наблюдаемый результат |
|---|---|
| BB-073, REQ-APP-001/005/014 | Миграция v1 → v2 сохранила прежний eventId и восстановила резервацию из business job. При противоречии сохранилась исходная версия v1. Независимая SQLite-копия прошла integrity и foreign key checks, вернула исходную публикацию и квитанцию уже удалённого draft. |
| BB-074, REQ-APP-003/004/008/010 | Приватный API выполнил создание, чтение, переименование и физический DELETE. Ключ CREATE после удаления вернул первоначальную квитанцию с resourceDeleted. Повтор DELETE сохранил прежнюю операцию. У двух процессов с одной revision победила одна мутация в каждой из четырёх пар update/update, update/delete, update/publish и delete/publish. |
| BB-074, REQ-APP-010/013 | Смена jobGrants отозвала выданную сессию, пустой grant запретил publish. Ограничение служебного credential сохранило действие пользовательских ограничений. Параллельное изменение прав ожидало блокировку активной проверки actor. Из runtime-роли чтение token_digest таблицы sessions завершилось отказом PostgreSQL. |
| BB-074, T-APP-012, серверная часть | Снимок сохранил прежние названия и удалённую запись до истечения срока. Проверены контекст другого actor и фильтра, четыре снимка на actor и истёкший курсор. Для каталога из 10 000 DRAFT и одного PUBLISHED полный снимок вернул 413, фильтр PUBLISHED вернул одну запись, создание следующего DRAFT вернуло 409. |
| BB-075, REQ-APP-006/007/009/017 | SIGKILL в восьми точках записи до COMMIT оставил исходный draft, его резервацию и прежнее число квитанций. SIGKILL после COMMIT сохранил один eventId. После подписи replay вернул тот же eventId, начальное PENDING_SIGNATURE и текущее READY_TO_SEND. Сохранённый payload содержал только jobId, executorId, taskDigest и requestedUnits. |

Среда проверки — Linux x86-64, Node 22.21.1, pnpm 10.18.3, SQLite 3.50.4 и PostgreSQL 17.12. Обе команды запускаются из корня. Для интеграционного теста нужны `initdb`, `pg_ctl` и `psql`, доступные обычному пользователю. [Транзакционные и отказные проверки](../../apps/demo-producer/test/drafts.test.mjs) · [Инструкция запуска сервиса](../../apps/demo-producer/README.md)

```sh
pnpm --filter @blobbus/demo-producer test:unit
pnpm --filter @blobbus/demo-producer test:integration
```

Для T-APP-002, T-APP-007 и T-APP-010 остаются браузерный CRUD, онбординг и сетевой прогон от созданного через UI черновика до финального business effect.

Чистая распаковка `git archive d3a5b18` прошла `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:contracts` и `pnpm protocol:vectors`. Все восемь команд вернули код 0. В модульных наборах прошло 31 испытание, в интеграционных — 14, в Foundry — 6. TypeScript и Solidity отдельно проверили векторы протокола.
