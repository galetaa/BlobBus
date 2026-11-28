# Приложение C. Reference vectors для BB-1

Эти значения рассчитаны при подготовке ТЗ для конкретного синтетического fixture. Keccak вычислен OpenSSL; ECDSA проверена против публичного ключа через cryptography/OpenSSL, recovery parity проверена операциями OpenSSL secp256k1. Проверены длины ABI/frame/blob и обратимость framing. Это **не запуск реализации BlobBus**, не KZG/testnet испытание и не независимая conformance проверка JavaScript/Solidity. На M1 значения должны совпасть у двух продуктовых реализаций; расхождение блокирует gate и расследуется.

## C.1. Входной Event fixture

Chain31337 и registry0x111… — только синтетический domain; контракт по этому адресу здесь не развертывался. Приватный scalar1 — общеизвестный учебный ключ для этой fixture; запрещено использовать его с реальными средствами. Payload0xdeadbeef — fixture для hashing, signature и codec; это не JSON GPU demo и не valid application admission. SchemaId0x444… — синтетический identifier без утверждения о соответствующей зарегистрированной схеме. На M1 отдельно добавляется полностью разрешенный application fixture с настоящим hash schema bytes.

```json
{
  "protocolVersion": 1,
  "chainId": "31337",
  "registry": "0x1111111111111111111111111111111111111111",
  "appId": "0x2222222222222222222222222222222222222222222222222222222222222222",
  "streamId": "0x3333333333333333333333333333333333333333333333333333333333333333",
  "producer": "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
  "producerEpoch": "0",
  "sequence": "1",
  "previousEventId": "0x0000000000000000000000000000000000000000000000000000000000000000",
  "schemaId": "0x4444444444444444444444444444444444444444444444444444444444444444",
  "eventType": 1,
  "createdAtMs": "1700000000000",
  "serviceClass": 2,
  "payload": "0xdeadbeef",
  "signature": "0x0a35f9129ae2a9d179909c2b359af19c50c7d625e879c2869e562d545fc83b4e11c81087c0062132dd2255b592d92655d138298bfbe00e84b9d816808a42fb301c",
  "expectedEventId": "0x7152dc00e365ba09ce917baff07a6fea663e101728bd48beb915e072040448ea"
}
```

Подпись недетерминированно создана один раз и сохранена как конкретный vector. Другая корректная low-s подпись того же digest остается тем же eventId; ожидать побайтово одинаковую подпись от любого signer нельзя.

## C.2. Ожидаемые значения

| Значение | Точные bytes/число |
|---|---|
| keccak256(empty) | `0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470` |
| EVENT_TYPEHASH | `0xf50127c5250a9f154fcf9362f83d12dafb6da93eac6ae6f225ec0c5d9794ec40` |
| DOMAIN_TYPEHASH | `0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f` |
| domainSeparator | `0x3f4306ea341c2d00ff057dbb095dda1f88969ebd1942d982e44e4b9761638413` |
| payloadHash | `0xd4fd4e189132273036449fc9e11198c739161b4c0116a9a2dccdfa1c492006f1` |
| structHash | `0x8a669df80e8f7ebb7e4499bf9ab3b6915ad93d1f12dda69b339bd088827325da` |
| eventId | `0x7152dc00e365ba09ce917baff07a6fea663e101728bd48beb915e072040448ea` |
| laneId | `0x32880a391c09f38c31799ca093b73275f7372deca9cf7e4089c5d14953c71588` |
| batchHash | `0xda8faa6bee60880a65c7c813d05d8c66fc791809f7ba0db91ccbd8e3036ef61d` |
| batchLength | `800` |
| frameLength | `126976` |
| blobLength | `131072` |
| blobSha256 | `0x8d5f4fd32fe74c0b8bc21b105a908aba9f3af2c84288bac3bafc4dd38784fd6b` |
| checkpointStructHash | `0x69169ab5115339b43f351341728704b8bb92cf8014bf7eeec16ec19577000b23` |
| checkpointId | `0x91927d3e3f77e87d54ccf7f7b86de5aff7ad2945ca96cf04daff3ca73c7e9cd3` |
| checkpointSignature | `0x46051c5cf7e68e2722bdb8dc5f81c09e434c23e1e750d7f9e1bee886f72eec4a2745d9926c017bb68dbda0fd866aae4918ad4ca994b96b662cf9803d673852a61c` |

Checkpoint использует тот же appId/streamId/producer/epoch, lastSequence1, lastEventId=eventId выше, issuedAtMs1700000001000. Его подпись не является подписью Event.

## C.3. Полные канонические ABI batch bytes

Ниже один batch из одного record. Строки hex нужно соединить без LF перед декодированием; префикс0x один. Это не transaction calldata функции publishCalldata: function selector и внешние ABI arguments добавляются отдельно.

```text
0x
424c4f4242555331000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000007a69
0000000000000000000000001111111111111111111111111111111111111111
2222222222222222222222222222222222222222222222222222222222222222
00000000000000000000000000000000000000000000000000000000000000c0
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000000020
0000000000000000000000007e5f4552091a69125d5dfcb7b8c2659029395bdf
3333333333333333333333333333333333333333333333333333333333333333
0000000000000000000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000000000000000
4444444444444444444444444444444444444444444444444444444444444444
0000000000000000000000000000000000000000000000000000000000000001
0000000000000000000000000000000000000000000000000000018bcfe56800
0000000000000000000000000000000000000000000000000000000000000002
0000000000000000000000000000000000000000000000000000000000000160
00000000000000000000000000000000000000000000000000000000000001a0
0000000000000000000000000000000000000000000000000000000000000004
deadbeef00000000000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000041
0a35f9129ae2a9d179909c2b359af19c50c7d625e879c2869e562d545fc83b4e
11c81087c0062132dd2255b592d92655d138298bfbe00e84b9d816808a42fb30
1c00000000000000000000000000000000000000000000000000000000000000
```

Внешний ABI header: magic=word0, codec=word1, chain=word2, registry=word3, appId=word4, array offset192=word5. Array count1, offset tuple32 относительно начала offsets section. Tuple head11words; payload offset352, signature offset416. Blob frame prefix — `00000320` (800 big-endian); после batch126172 нулевых frame bytes. Затем каждая31-byte группа дополняется старшим нулевым byte до32.

## C.4. Негативные мутации

| Изменение | Ожидаемый результат |
|---|---|
| payloaddeadbeef→deadbeee, оставить исходную signature | Новый payloadHash/eventId; INVALID_SIGNATURE |
| chainId31337→31338 или другой registry с исходной signature | Domain mismatch либо invalid signature в иной среде |
| v27/28 заменить на0/1 | INVALID_SIGNATURE, implicit normalization запрещена |
| s заменить на n−s | High-s rejected даже если математически эквивалентно |
| Сменить только валидную подпись того же digest | Duplicate eventId; иной batchHash допустим |
| Добавить byte к ABI batch | STRUCTURE_INVALID из-за noncanonical/trailing data |
| Указать frame length801 при тех же800bytes batch | STRUCTURE_INVALID либо trailing decode failure |
| Сделать frame padding ненулевым | STRUCTURE_INVALID |
| Старший byte field element сделать1 | Не BB-1 framing, reject |
| Корректный canonical ABI, но signature64bytes у отдельного record | Record INVALID, batch PARTIALLY_VALID |
| Корректный canonical ABI, payload8193bytes у record | Record INVALID, независимые lanes могут продолжиться |
| Эту binary fixture проверить под GPU JSON schema | INVALID_SCHEMA; это ожидаемо для другой application schema |

## C.5. Что дополнить при реализации

M1 создает machine-readable fixture files из этого Markdown и сравнивает viem/Foundry hash+ABI outputs. M0/M2 добавляют реальные KZG commitment/versioned hash/proofs под закрепленным setup, transaction calldata/selectors/topics и RPC roundtrip. Здесь намеренно не выдуманы KZG commitments или deployed receipts. Полный131072-byte blob однозначно восстанавливается из указанных800ABIbytes и framing; его SHA-256 приведен для проверки генерации.
