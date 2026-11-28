# BlobBusRegistry BB-1

Команды из корня репозитория используют Foundry 1.7.1 для Linux x86_64 и solc 0.8.30. Контракт собирается для Prague с оптимизатором (200 проходов). Реализация EIP-712 и восстановления ECDSA использует OpenZeppelin Contracts 5.4.0. Унаследованный метод ERC-5267 `eip712Domain()` входит в сгенерированный ABI.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:contracts
pnpm protocol:vectors
```

## Развёртывание в локальном Electra devnet

Тестовая установка использует тот же профиль Geth/Lighthouse, что и BB-001. В рабочей оболочке нужны Kurtosis 1.23.0 и jq. Из корня репозитория выполните следующие команды. Генератор сохраняет одноразовый ключ в закрытый каталог. Имя enclave и путь к каталогу нужны для повтора и остановки.

```sh
(cd infra/m0 && pnpm install --frozen-lockfile)
export BB_DEVNET_DIR=$(node infra/m0/prepare-devnet.mts)
enclave=$(basename "$BB_DEVNET_DIR" | tr '[:upper:]' '[:lower:]')
kurtosis run --enclave "$enclave" --args-file "$BB_DEVNET_DIR/config.yaml" \
  github.com/ethpandaops/ethereum-package@5.0.1 >/dev/null 2>&1
export M0_EL="http://127.0.0.1:$(kurtosis port print --format number "$enclave" el-1-geth-lighthouse rpc)"
export M0_CL="http://127.0.0.1:$(kurtosis port print --format number "$enclave" cl-1-lighthouse-geth http)"
export BB_GENESIS_HASH=$(curl -fsS -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["0x0",false]}' "$M0_EL" | jq -er '.result.hash')
```

После появления первого execution payload в CL выполните следующие команды. В CLI задан лимит резервирования 0,1 тестового ETH для одного развёртывания. SQLite сохраняет подписанную транзакцию до отправки. При неизвестном результате повторите команду с тем же каталогом и genesis. В read-only проверке используется только EL.

```sh
node contracts/scripts/deploy.mts >"$BB_DEVNET_DIR/manifest.tmp" && mv "$BB_DEVNET_DIR/manifest.tmp" "$BB_DEVNET_DIR/manifest.json"
node contracts/scripts/verify.mts "$BB_DEVNET_DIR/manifest.json"
kurtosis enclave stop "$enclave"
```

Проверка исходного кода сверяет Keccak каждого Solidity-файла с build metadata. CLI сравнивает runtime bytecode с артефактом с учётом immutable slots, проверяет адрес CREATE и EIP-712 separator, затем записывает фактический runtime codehash. Повторное чтение сверяет канонический блок, receipt, creation/runtime hashes и separator.

## Доказательства

28 ноября 2026 года реальный локальный Geth/Lighthouse включил deployment в блок 12. Два повтора из того же журнала вернули совпадающие manifest. Проверка исходного manifest прошла, а поочерёдные замены runtime hash, creation hash, genesis hash, deployment block hash и domain separator завершились ошибкой. Это покрывает локальный deployment BB-013 и часть T-CHAIN-009. Сквозной G3 отдельно требует публикации batch, независимого reader и применения consumer. [Manifest прогона](../infra/evidence/registry-electra.json)
