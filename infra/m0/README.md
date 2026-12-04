# BB-001. Квалификация локального транспорта

Проверка для REQ-ARCH-006 и REQ-CHAIN-006 запускает один Geth, Lighthouse beacon node и validator client. Новый плательщик получает тестовый баланс при создании genesis. Скрипт отправляет себе две подписанные транзакции и сверяет результат с EL и CL.

| Транспорт | Условие успеха |
| --- | --- |
| Calldata, type 2 | Receipt успешен, hash транзакции находится в блоке по указанному индексу, полученный input совпадает с тестовыми bytes. |
| Blob, type 3 | Receipt успешен. Beacon block соответствующего slot содержит тот же execution block hash. Из CL получен полный blob, проверены commitment/versioned hash, KZG proof и все 131072 bytes. |

## Повтор запуска

Для прогона использованы Linux x86_64, Node 22.21.1, pnpm 10.18.3, Docker и Kurtosis CLI 1.23.0. Сборке нативного c-kzg нужны Python, make и C/C++ toolchain. Для запуска нужен jq. Команды выполняются из корня проекта.

```sh
cd infra/m0
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
./run.sh
```

Скрипт использует ethereum-package версии 5.0.1 и конфигурацию в [devnet.yaml](devnet.yaml). Каждый прогон создаёт новый enclave и закрытый временный каталог, путь печатается до запуска. В каталоге сохраняется список запущенных сервисов. Одноразовый ключ доступен только владельцу и удаляется при выходе из скрипта. Только после успешной проверки появляется переносимый файл `result.json`. Скрипт останавливает свой enclave при выходе. [Описание upstream-пакета](https://github.com/ethpandaops/ethereum-package/tree/5.0.1)

Текущая проверенная пара клиентов и квитанции обоих транспортов записаны в [активном результате M0](electra-current.json). При замене образа сначала выполните `./run.sh` с закреплёнными digest и проверьте полученный `result.json`. Развёртывание Registry сверяет версии клиентов с этим результатом. Предыдущие наблюдения сохранены в `electra-run.json` и `electra-clean-repeat.json`.

## Граница проверки

Проверяются включение в наблюдаемую каноническую цепочку и получение свежих данных на локальном Electra с одним валидаторным клиентом. Тест использует небольшой фиксированный набор bytes. Публикация через Registry, подписанные BB-1 события, finality, устойчивость к reorg, historical retention и переход через fork имеют отдельные проверки в M1–M3 и последующей приёмке.

При первоначальной проверке Geth v1.17.11-unstable (6fe8b63d) принял type 2, но отклонил EIP-4844 v0 на eth_sendRawTransaction с ошибкой `unexpected sidecar version, want: 1, got: 0`. Эта комбинация исключена из профиля. Ошибка отправки blob завершает прогон.

Отдельно проверена связка Geth v1.16.4 с Lighthouse v8.3.3 на Electra. EL принял blob transaction, однако CL отклонил предложение блока с ошибкой `InvalidCellProofLength { expected: 128, actual: 1 }`. Этот результат показывает, почему для BB-001 проверяется получение тела из consensus client после включения. Версия ethereum-package 6.1.0 также пыталась запускать Geth v1.16.4 с отсутствующим у него флагом `--override.genesis`.

## Результат 28 ноября 2026

BB-001 прошёл два запуска с разными genesis и плательщиками. Для повторного прогона зависимости установлены из lockfile в чистый каталог. TypeScript strict, проверка KZG и отклонение изменённых bytes прошли. В каждом devnet получены два успешных receipt и восстановлен один blob с одинаковым SHA-256. В JSON указаны блоки, transaction hashes, версии клиентов и checksum trusted setup. У исходного дерева ещё нет commit. Повторный результат содержит SHA-256 текущих скриптов, конфигурации и lockfile. [Первый прогон](electra-run.json) · [Чистый повтор](electra-clean-repeat.json)

### Прогон приложений на новом genesis

Из корня рабочего Git checkout выполните `pnpm install --frozen-lockfile` и `pnpm --dir infra/m0 install --frozen-lockfile`. Для браузерного сценария установите Chromium командой `pnpm --filter @blobbus/dashboard exec playwright-core install chromium`. Команда `pnpm test:dev:electra` создаёт отдельный одноразовый enclave с двумя тестовыми плательщиками, собирает и разворачивает Registry и проверяет deployment. Исходники контракта и lockfile должны совпадать с записанным в Git коммитом.

Прогон публикует JobDraft из Chromium через BFF, подписывает событие, проверяет durable admission после перезапуска, отправляет batch в частную сеть и ждёт финализации. Для независимой проверки используются собственный scanner reader, отдельная SQLite consumer и квитанция ACK. Сумму в бюджетном журнале publisher прогон сверяет с двумя составляющими финальной стоимости транзакции — исполнением и blob gas. Прогон ждёт естественной финализации сети, что может занять несколько эпох. В закрытом каталоге прогона остаются `application.json` с наблюдениями и `result.json` с результатом проверки пинов. При завершении скрипт останавливает enclave и удаляет одноразовые файлы ключей и конфигурацию genesis.

[Прогон с выдачей ключей через панель и BFF](../../coursework/evidence/local-finalized-ui/application.json) зафиксировал blob в блоке 11. При высоте 81 reader уже видел это вхождение. Локальные inbox, бизнес-таблица и ACK для события оставались пустыми. После финализации consumer записал задание и commit, а reader принял ACK для той же позиции. [Наблюдение до финализации](../../coursework/evidence/local-finalized-ui/before-finality.json) · [Квитанция в браузере](../../coursework/evidence/local-finalized-ui/admission-receipt.png) · [Проверка deployment](../../coursework/evidence/local-finalized-ui/result.json)
