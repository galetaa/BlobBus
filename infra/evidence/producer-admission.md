# Producer и приём событий BB-1

Проверенный путь проходит от локальной бизнес-команды через SQLite outbox, EIP-712 signer и HTTP до квитанции publisher в PostgreSQL. Для чтения статуса SDK заново вычисляет eventId и laneId из возвращённых metadata. Outbox сохраняет подписанные bytes после приёма.

| Сценарий | Наблюдение |
| --- | --- |
| BB-009/010, REQ-PROTO-010, T-PROTO-019/020 | Четыре схемы сверяются с manifest. Подмена bytes или pin отклоняется. Подписанный разрешённый JobCreated проходит проверку схемы и ABI round trip. [Fixture](../../fixtures/gpu-v1/event.json) |
| BB-021, REQ-REL-001, T-REL-001 | SIGKILL до SQLite commit оставил пустые business/outbox. После commit повтор вернул прежний eventId. После остановки между вычислением подписи и записью worker возобновил подписание исходного digest. Проверены конкурирующие writers и восстановление из SQLite backup. |
| BB-014/015, T-DATA-001/004 | Миграции с пустой и предыдущей версии проверены в PostgreSQL 17.12. Отдельные runtime identities получают отказ при чтении чужой schema, DDL и переходе в роль migrator. |
| BB-016/022/023, REQ-REL-002, T-API-001/003/004 | Двенадцать запросов одного urgent event заняли один slot, получили один deadline и однократное списание tokens. Schema-invalid вариант с подлинной подписью сохранил конфликт и обе подписи. Блокировка и повторный отказ содержат ID evidence. |
| T-REL-002 | Дочерний Fastify-процесс остановлен SIGKILL непосредственно до PostgreSQL COMMIT и после успешного COMMIT до HTTP-ответа. В первом случае запрос оставил ноль новых событий и квитанций. Во втором возникла одна квитанция. Повтор на работающем экземпляре получил DUPLICATE. [Проверка](../../apps/publisher/test/admission.test.mjs) |
| Права и восстановление отправки | Через loopback SDK отправил два события по порядку. Клиент потерял первый ответ 202, закрыл и снова открыл SQLite, отправил идентичное тело и получил 200. Отзыв ключа вступил в силу для следующего запроса. Для metadata и raw content проверены отдельные grants. |

Чистая распаковка `ed0cbfd` на Linux x86_64, Node 22.21.1, pnpm 10.18.3 и встроенная SQLite 3.50.4 прошла frozen install, lint, typecheck, build, test:unit, test:integration, test:contracts и protocol:vectors. В ней прошли 17 модульных, 6 интеграционных и 6 Solidity-тестов. Дополнительный T-REL-002 из `456d2e2` прошёл на том же хосте. Интеграции запускаются командой `pnpm test:integration` в одноразовом PostgreSQL.

Область этих измерений заканчивается на durable admission. Отправка очереди в Registry, независимое восстановление reader, применение consumer, показатели производительности и cloud acceptance требуют отдельных прогонов. Полный R1 и учебные gates открыты. [Инструкция запуска](../../apps/publisher/README.md)

## Локальная проверка отказов

Из корня репозитория запустите `pnpm test:fault`. Команда собирает четыре приложения и воспроизводит остановку SQLite producer и consumer на границах commit, потерю HTTP-ответа после внешнего изменения, SIGKILL publisher до и после commit, потерю ответа RPC, смену lease, reorg, выдачу DLQ и конфликт финализированной истории. PostgreSQL запускается во временных кластерах. Сетевые сценарии этого набора используют управляемые ответы RPC. Финальность в собственной сети и восстановление архива подтверждаются отдельными прогонами. [Внешний HTTP-эффект](external-effect.json) · [Повтор доставки в частной Electra](event-content/delivery-replay-electra.json)

После SIGKILL между commit и ответом новый процесс `publisher serve` открыл прежнее хранилище. От наблюдаемой остановки до ответа 200 на `/health/ready` прошло 436 мс, до подтверждённого повтора через SDK — 484 мс. Квитанция DUPLICATE сохранила eventId, acceptedAt и deadlineAt. Замер T-NFR-003 охватывает HTTP intake на исправной PostgreSQL. Восстановление sender с проверкой старых nonce и восстановление reader требуют отдельных измерений. [Измерение процесса](intake-restart.json)
