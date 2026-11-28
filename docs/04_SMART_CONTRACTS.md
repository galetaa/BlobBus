# 04. Контракт регистрации и интеграция с Ethereum

## 1. Назначение и ограничения

Контракт `BlobBusRegistry` связывает appId и метаданные batch с конкретной транзакцией. Он не хранит очередь, payload, ledger последовательностей или бизнес-состояние. Он не проверяет подписи всех records. Поэтому successful receipt не означает valid event. Полная проверка выполняется независимым reader.

R1 использует один immutable registry. Нет owner, upgrade proxy, pause, payable функций, fee collection, allowlist storage, токена и внешних вызовов. Авторизация producer задается manifest reader, а не разрешением отправить транзакцию. Переразвертывание контракта меняет EIP-712 domain и является новой средой с новыми подписями.

Solidity compiler и `evmVersion` фиксируются на M0 после проверки active fork. Нужен opcode BLOBHASH; локальный эмулятор без корректного blob transaction path не заменяет интеграционные испытания. Для checkpoint применять закрепленные версии OpenZeppelin EIP712/ECDSA либо эквивалентную проверенную библиотеку после ADR; в reference implementation используется OpenZeppelin.

Минимальные checkpoint методы и их unit tests входят в P0 и развертываются сразу вместе с batch methods: immutable контракт нельзя дополнять позднее без смены domain. Полный relay/reader/checkpoint completeness workflow остается P1.

## 2. Полный публичный интерфейс

```solidity
interface IBlobBusRegistry {
    struct Checkpoint {
        bytes32 appId;
        bytes32 streamId;
        address producer;
        uint64 producerEpoch;
        uint64 lastSequence;
        bytes32 lastEventId;
        uint64 issuedAtMs;
    }

    event BlobBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed versionedHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount,
        uint8 blobIndex
    );

    event CalldataBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed batchHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount
    );

    event CheckpointPublished(
        bytes32 indexed checkpointId,
        bytes32 indexed appId,
        address indexed producer,
        bytes32 streamId,
        uint64 producerEpoch,
        uint64 lastSequence,
        bytes32 lastEventId,
        uint64 issuedAtMs,
        address relayer
    );

    error InvalidAppId();
    error UnsupportedCodec(uint16 supplied);
    error InvalidByteLength(uint256 supplied);
    error InvalidMessageCount(uint32 supplied);
    error InvalidBlobIndex(uint8 supplied);
    error MissingBlob();
    error MultipleBlobsNotSupported();
    error InvalidCheckpointFields();
    error InvalidCheckpointSignature();

    function publishBlob(bytes32 appId, uint16 codecVersion,
        uint32 byteLength, uint32 messageCount, uint8 blobIndex)
        external returns (bytes32 versionedHash);

    function publishCalldata(bytes32 appId, uint16 codecVersion,
        uint32 messageCount, bytes calldata batchBytes)
        external returns (bytes32 batchHash);

    function publishCheckpoint(Checkpoint calldata cp,
        bytes calldata signature) external returns (bytes32 checkpointId);

    function hashCheckpoint(Checkpoint calldata cp)
        external view returns (bytes32 checkpointId);

    function domainSeparator() external view returns (bytes32);
}
```

`hashCheckpoint` и `domainSeparator` — диагностические view helpers. Они не создают state и не являются единственным oracle правильности SDK: независимые vectors обязательны. Конструктор reference contract не принимает owner и вызывает EIP712 с `BlobBus`, `1`. Внешние constant getters допустимы только если документированы ABI. Empty calldata, неизвестный selector и переданный ETH отклоняются стандартным nonpayable/no-fallback поведением.

## 3. Проверки функций

### 3.1 publishBlob

Порядок ошибок фиксируется для предсказуемых tests:

1. appId !=0, иначе `InvalidAppId`.
2. codecVersion ==1, иначе `UnsupportedCodec`.
3. 1≤byteLength≤126972, иначе `InvalidByteLength`.
4. 1≤messageCount≤256, иначе `InvalidMessageCount`.
5. blobIndex==0, иначе `InvalidBlobIndex`.
6. `blobhash(0)!=0`, иначе `MissingBlob`.
7. `blobhash(1)==0`, иначе `MultipleBlobsNotSupported`.
8. Emit `BlobBatchPublished` с `publisher=msg.sender`, return blobhash(0).

Контракт не имеет доступа к полным blob bytes и не может сравнить actual byte length или messageCount с содержимым. Их проверит reader. Поле versionedHash не передается вызывающим: оно извлекается opcode из transaction blob hashes. Registration с metadata, которая не соответствует blob, останется on-chain фактом, но не пройдет application verifier.

### 3.2 publishCalldata

Проверки appId, codec, actual `batchBytes.length` и messageCount аналогичны. Length берется из calldata, пользователь не задает отдельную длину. `batchHash=keccak256(batchBytes)`. Emit с `publisher=msg.sender`. Полный ABI decode batch и signatures не выполняются. В R1 publisher использует обычную type-2 transaction без blobs; транзакция с лишними blobs для этого метода не используется и не включается в экономические baseline без отдельного объяснения.

### 3.3 publishCheckpoint

Проверяются nonzero appId/streamId/producer; согласованность пары lastSequence/lastEventId; длина signature65; low-s; v27/28; recovered address==cp.producer. Сначала поля, затем подпись. Все ошибки подписи нормализуются к `InvalidCheckpointSignature`, чтобы внешняя ABI не зависела от внутреннего enum библиотеки. Epoch0 допустима. issuedAtMs не используется как TTL и не проверяется против block.timestamp; это пользовательское диагностическое поле.

Digest точно соответствует [03_PROTOCOL.md](03_PROTOCOL.md). Caller может быть любым relayer. В event сохраняется `relayer=msg.sender`. Registry не проверяет allowlist и не хранит highest sequence: повтор того же checkpoint может породить еще один occurrence; consumer/reader dedup по checkpointId. Lower compatible checkpoint не отклоняется. Publishing checkpoint не создает соответствующие Event records и не гарантирует их доступность.

## 4. Deployment manifest

После M0/M2 в репозитории создается versioned manifest. Ниже перечислены обязательные поля; конкретные адреса нельзя подставлять до реального deployment:

| Поле | Источник/проверка |
|---|---|
| chainId, chainName | RPC `eth_chainId` и конфигурация среды |
| genesisHash или иной устойчивый network fingerprint | Chain provider, проверка при старте |
| registryAddress, deploymentTx, deploymentBlockNumber, deploymentBlockHash | Фактический receipt и canonical block |
| runtimeBytecodeHash, creationBytecodeHash | Артефакты build и `eth_getCode` |
| compilerVersion, optimizer settings, evmVersion | Foundry/build metadata |
| sourceCommit, ABI digest, artifact digests | Release pipeline |
| eip712Name/version/domainSeparator | Контракт и независимый SDK расчет |
| codecVersion, magic, max lengths | BB-1 constants |
| activeFork, blob wrapper type, KZG binding/setup digest | M0 capability test |
| firstScanBlock | Deployment block, не произвольный «последний» блок |

SDK при запуске сверяет chainId, network fingerprint, contract codehash и domain. При несовпадении write operations блокируются. Read-only диагностический режим обязан показывать mismatch, а не продолжать будто это та же среда.

## 5. Blob transaction и KZG adapter

Подписывается type-3 blob transaction с одним blob, correct versioned hash, destination Registry, ABI input publishBlob, value0 и nonce из durable coordinator. Network serialization формируется совместимой закрепленной библиотекой. После PeerDAS формат распространения и proof material может отличаться от исходного EIP-4844; нельзя просто скопировать старый wrapper и считать его пригодным [S02–S04](20_SOURCES.md).

M0 обязан экспериментально проверить: построение корректного blob, commitment, нужного proof material; прием RPC; inclusion; receipt/log; получение всех bytes reader через доступный EL/CL/archive path; независимую сверку versioned hash. Сохраняются sanitized request/response evidence, версии узлов и библиотек. Ошибка bindings либо отсутствующий retrieval path блокируют релиз, а не переключаются молча на mock.

Если у reader уже есть полный blob из недоверенного archive, допускается повторно вычислить KZG commitment и сравнить полученный versioned hash с canonical tx. Наличие исходного transport proof не является обязательным для этого метода полной проверки. При восстановлении из cells проверяются соответствующие cell proofs и библиотечная реконструкция. Один совпавший cell и Merkle proof произвольного app-root не доказывают весь batch.

## 6. Canonical occurrence и finality

Для каждого log reader хранит `(chainId,blockHash,txHash,logIndex)`, block number, parentHash, receipt status, tx index, log address/topics/data, транспорт и hash binding. Receipt status обязан быть1. Проверяется tx `to==registry`, method selector, appId и metadata. Для blob также проверяется, что emitted versionedHash равен tx.blobVersionedHashes[0] и blobIndex0. Direct-call restriction BB-1 исключает необходимость trace API.

Первая запись имеет INCLUDED, затем FINALIZED после сверки finalized head принятого chain source. Номер блока без blockHash недостаточен. Повторный scan использует immutable block identity. Если неfinalized ветка меняется, occurrences помечаются ORPHANED, а valid signed content сохраняется. Canonical verified duplicate может поддерживать доступность event даже если другая occurrence orphaned. Для finalized ancestry conflict останавливаются application delivery и дальнейшие mutations, требующие уверенности в истории; запускается runbook.

## 7. Газ, стоимость и отказ публикации

До подписания выполняются gas estimate с реальным input, проверка active network tx gas cap, balance и budget reservation. Max fee caps — верхний предел, а не actual expense. Любой reverted paid transaction учитывается в расходах. Не фиксировать константой старый calldata cost без учета active fork, floor и estimateGas [S05](20_SOURCES.md). Пределы газа/количества blobs берутся из capability manifest; параметры одной сети не выдаются за универсальные.

R1 не обещает hardcoded upper gas estimate для всех batch payload patterns. Gas snapshots контракта обязательны как regression baseline с конкретным compiler/fork; regression threshold10% инициирует review, а не автоматически доказывает ошибку. Для publishBlob calldata мала, но общий расход включает blob gas и submission overhead.

## 8. Нормативные требования

| ID | Требование | Приоритет | Проверка |
|---|---|---|---|
| REQ-CHAIN-001 | Registry реализует точный ABI, emit-only batch registration, без admin/proxy/payable/business storage | P0 | Solidity review, ABI diff, Foundry tests |
| REQ-CHAIN-002 | publishBlob получает hash через BLOBHASH и допускает ровно один blob index0 | P0 | Zero/one/two blobs и metadata edge cases |
| REQ-CHAIN-003 | publishCalldata использует actual bytes length и Keccak batchHash | P0 | Измененный input/hash/length |
| REQ-CHAIN-004 | Checkpoint проверяется тем же EIP-712 domain и strict ECDSA, relayer не ограничен | P0 | SDK/Solidity digest equality, invalid signer |
| REQ-CHAIN-005 | Deployment manifest содержит реальные receipt, codehash, compiler/fork и firstScanBlock | P0 | Fresh deployment и startup mismatch tests |
| REQ-CHAIN-006 | Blob path реально работает на выбранном fork и проверяется независимым retrieval | P0 | M0 capability gate + R1 end-to-end |
| REQ-CHAIN-007 | Reader проверяет log/receipt/tx/commitment связи, а не только event signature | P0 | Подмена canonicality и source data |
| REQ-CHAIN-008 | Finality хранится отдельно от verification/availability; finalized ancestry conflict вызывает HALT | P0 | Reorg и finality alarm tests |
| REQ-CHAIN-009 | Fee estimate учитывает активный fork, gas limit и balance; actual cost основан на receipt | P0 | Calldata/blob/revert accounting |
| REQ-CHAIN-010 | Контрактный artifact воспроизводим и не содержит непроверенных deployed addresses | P0 | Clean build и bytecode compare |
| REQ-CHAIN-011 | SDK/reader явно отвергают неподдерживаемый domain/fork/registry, не делают silent downgrade | P0 | Capability mismatch tests |
| REQ-CHAIN-012 | Полный blob из archive независимо связывается с tx через KZG commitment/versioned hash | P0 | Corrupt archive и false proof tests |

## 9. Контрактный review checklist

Проверить порядок/типы event fields; max bounds; selector/event topic hashes из compiler ABI; отсутствие dynamic external call/reentrancy surface; domain behavior при изменении chainId; signature malleability; low-s; repeated checkpoint; нулевые ID; overflow перед cast длины; поведение nonpayable; корректность blobhash opcode под выбранным EVM; отсутствие лишнего state; licensing заимствованных библиотек. Private test keys не должны совпадать с signer тестовой сети. Deploy в реальную сеть и трата средств выполняются только в отдельной явно настроенной среде разработки, не являются результатом предоставления этого ТЗ.
