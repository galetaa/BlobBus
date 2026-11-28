# Восстановление до подписанной границы и отказ трёх источников

28 ноября 2026 года три producer подписали по две границы потока на позиции 10. В приватной Electra пакет с 60 событиями вошёл в блок 7. Registry принял шесть отдельных вызовов publishCheckpoint в блоках 18, 23, 28, 33, 39 и 44. Из общего бюджета payer после финализации списано 254800467876308 wei. Каждая квитанция содержит собственные nonce, расход и hash транзакции. Повтор отправки каждой границы через SDK вернул тот же relayOperationId. [Квитанции и проекции](a8-a9-checkpoints-electra.json)

| Условие | Наблюдение |
|---|---|
| Прямое чтение Geth/Lighthouse | Reader независимо подтвердил шесть подписанных префиксов. Все 60 eventId дошли до локального inbox, бизнес-проекция содержит 18 завершённых и 6 созданных заданий. |
| Новые БД reader и consumer, publisher выключен, sidecar HTTP 410 и оба архивных endpoint HTTP 503 | Reader увидел финализированные контрольные точки. По каждой из шести lane API вернул FINALIZED_UNRESOLVED, verifiedThroughSequence 0 и пропуск с 1 по 10. Настоящий poll consumer вернул 0 событий. В SQLite было 0 inbox и 0 курсоров. |
| После возврата доступа к первому архиву | Повреждённый объект оставил 0 распознанных записей. После восстановления исходных байтов reader проверил blob, все шесть границ перешли в SATISFIED. Совпали eventId, позиции, блоки, транзакции и SHA-256 бизнес-проекции независимых прогонов. |
| Пользовательский интерфейс | Viewer открыл контрольную точку в Chromium с серверной сессией и увидел пропуск 1–10. После восстановления обновление той же карточки показало проверенную позицию 10. [До восстановления](../../coursework/screenshots/recovery/checkpoint-gap.png) · [После восстановления](../../coursework/screenshots/recovery/checkpoint-satisfied.png) |

Для повтора разверните [локальный Registry](../../contracts/README.md). В том же окружении выполните команды из корня. Требуются PostgreSQL, Chromium для закреплённого Playwright и переменная BB_MINIO_BIN из [инструкции архива](../../packages/archive/README.md).

```sh
pnpm build
BB_QUALIFY_SCENARIO=CHECKPOINTS bash apps/publisher/test/qualify-dispatch.sh
BB_QUALIFY_SCENARIO=CHECKPOINTS bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node packages/archive/test/with-minio.mjs bash apps/publisher/test/qualify-archive.sh
node apps/reader/test/compare-archive.mjs capture "$BB_DEVNET_DIR/checkpoint-proof.json"
```

Сохранённый результат проверяется командой `node apps/reader/test/compare-archive.mjs verify infra/evidence/a8-a9-checkpoints-electra.json`. Для REQ-PROTO-011, REQ-API-014, T-REL-014/015 и T-UI-002 зафиксирован один deployment на одном хосте. Недоступность трёх источников задавалась управляемыми HTTP-ответами, архив восстановлен из локального MinIO. Проверка аварии независимого физического хранилища остаётся отдельной задачей. Чистая распаковка 9078c66 прошла frozen install, lint, typecheck, build, unit, integration, archive, browser, contracts и protocol vectors.
