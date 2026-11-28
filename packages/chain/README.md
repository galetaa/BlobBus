# Registry transport BB-1

`registryBatch` фиксирует один упорядоченный набор проверенных событий и строит calldata обоих методов Registry. `createElectraSidecar` использует закреплённый в M0 trusted setup, упаковывает batch и проверяет KZG proof. Поддерживаемый в этом адаптере fork — Electra. `estimateRegistryBatch` вызывает Geth для обоих transport с одним block hash, запрашивает баланс и fee history и проверяет canonicality и возраст quote.

`priceTransports` сравнивает integer wei для одного batch. Для каждого варианта результат содержит оценку и денежный резерв либо причину исключения. При равенстве оценок выбирается calldata. Бюджет учитывает уже зарезервированные суммы, окончательные расходы и при наличии остаток run budget. `signRegistryTransaction` принимает выделенный nonce и отдельный signer. Результат содержит hash подписанной транзакции, точные подписанные bytes и сетевые bytes с blob sidecar.

## Локальная квалификация BB-024

Запустите свежую выделенную сеть и выполните deployment по [инструкции Registry](../../contracts/README.md). После проверки deployment и до остановки enclave выполните из корня репозитория следующие команды в той же оболочке с экспортированными `BB_DEVNET_DIR`, `M0_EL`, `M0_CL` и `BB_GENESIS_HASH`.

```sh
node packages/chain/test/qualify.mjs
node packages/chain/test/qualify.mjs
jq '.steps[] | {transport, hash, blockNumber, gasUsed, blobGasUsed}' "$BB_DEVNET_DIR/bb024.json"
kurtosis enclave stop "$enclave"
```

Квалификационный runner использует тестовый payer свежей сети после единственного Registry deployment с nonce 0. Для события он подписывает синтетический JobCreated тестовым producer в фактическом domain. Runner отправляет один batch через оба транспорта, чтобы проверить оба вызова. Каждую подписанную транзакцию и quote он сначала сохраняет в отдельный SQLite journal. Повтор использует этот же journal. Два платежа относятся к двум реально включённым транзакциям.

В прогоне 28 ноября 2026 года batch из 928 bytes включён в блоки 24 и 25. Для обеих транзакций проверены адрес Registry, входные данные, event log и hash блока. Для blob проверены versioned hash, commitment, proof и извлечённый из CL payload. Второй запуск вернул побайтово тот же JSON. Наблюдаемая стадия обеих квитанций — INCLUDED. Сквозное планирование и резервирование очереди в publisher и независимая проверка финальности reader относятся к следующим этапам. [Результат BB-024](../../infra/evidence/registry-batches-electra.json)
