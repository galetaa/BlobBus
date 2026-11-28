# Проверка foundation BB-1

| Участок | Выполненная проверка | Фактический результат |
| --- | --- | --- |
| BB-001, REQ-ARCH-006, REQ-CHAIN-006 | Два запуска Electra с отдельными genesis, calldata и blob, KZG и получение из CL | Оба прогона успешны. [Повтор](../m0/electra-clean-repeat.json) |
| BB-002/003, REQ-NFR-006 | Linux x86_64, Node 22.21.1, pnpm 10.18.3. Чистая распаковка коммита `29b55ba`, frozen install, lint, typecheck, build, test:unit, test:contracts, protocol:vectors | Все семь команд завершились с кодом 0. Pins остальных компонентов R1 остаются открытыми. |
| BB-004, REQ-OPS-010 | Workflow с read-only permissions, pinned actions и проверкой SHA-256 двух артефактов | Локальные команды проверены. Запуск на GitHub Actions — NOT_RUN. |
| BB-005/006, T-API-005, T-PROTO-001/002/003 | uint64/uint256, high-s, v, длина, чужой digest, точные App C Event/Checkpoint digests и recovered EOA в TS/Solidity | Эталоны совпали. |
| BB-007/008, T-PROTO-005…010/021 | Canonical ABI round trip, динамические offsets, длина, padding, metadata, физическая вместимость, отдельные raw records 8193/64, blob frame и SHA-256 | Локальные проверки пройдены. Интеграция reader с KZG, схемами и delivery остаётся открытой. |
| BB-011/012, REQ-CHAIN-001…004 | Forge unit и fuzz, логи, порядок ошибок, 0/1/2 blob hashes, calldata hash, подпись checkpoint и повтор | Шесть тестов прошли, включая 256 fuzz-примеров. |
| BB-013, T-CHAIN-009 | Deployment Registry на новом EL/CL devnet, два replay, сравнение байткода, read-only проверка и пять подмен manifest | Сохранён [фактический manifest](registry-electra.json). |

В эталонном TypeScript-прогоне — восемь тестов, в том числе проверка bounded ABI offsets и разделения подлинности подписи и валидности схемы. Синтетическая политика в unit-тесте применима только к fixture приложения C. Дальнейшие BB-009/010 требуют версионированных схем и разрешённого application fixture. Инженерные gates G0–G8 и учебные C0–C5 пока открыты.
