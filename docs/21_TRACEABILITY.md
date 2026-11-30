# 21. Матрица трассируемости

Строки этой матрицы задают план проверок. Фактические результаты отдельных прогонов собраны в [каталоге испытаний](../infra/evidence/) и [учебных материалах](../coursework/evidence/). Данная матрица связывает 314 нормативных требований с разработкой и стартовым набором проверок. Исходные формулировки и приоритет находятся в профильной главе; здесь они не переопределяются.

Test IDs ведут к [основному каталогу](12_TEST_STRATEGY.md) и [учебным проверкам](22_COURSEWORK_ALIGNMENT.md); вместе 137 сценариев; задачи — к [backlog](18_BACKLOG.md); gates — к [приемке](16_ACCEPTANCE.md). Для составных требований реализатор добавляет именные assertions ко всем частям метода проверки. Тест общего сценария не заменяет review, нагрузочное измерение или runbook drill, прямо требуемые нормой. Строки с ручным методом должны получить протокол шагов, наблюдения, reviewer и evidence digest.

После реализации каждой строке добавляются implementation path/commit, run ID, evidence URI+SHA256, фактический PASS/BLOCKED/FAIL и defect reference. Ни один статус не повышается автоматически от наличия файла теста или процента coverage. P2 tickets не закрывают обязательные P0/P1 требования.

## CORE: 7 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CORE-001](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Чистое развертывание и сценарий end-to-end |
| [REQ-CORE-002](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Review README, ABI, SDK и compatibility matrix |
| [REQ-CORE-003](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Восстановление с пустой БД в отдельном окружении |
| [REQ-CORE-004](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Проверка UI, документации и demo |
| [REQ-CORE-005](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Матрица трассируемости и приемочный отчет |
| [REQ-CORE-006](00_SCOPE.md) | P1 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Повтор эксперимента независимым запуском |
| [REQ-CORE-007](00_SCOPE.md) | P0 | TL; BB-001, BB-067–070 | T-CHAIN-001, T-REL-008, T-REL-015 | G0 / G8; Review релизных материалов |

## ARCH: 10 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-ARCH-001](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Dependency check и unit tests |
| [REQ-ARCH-002](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Independent recovery test |
| [REQ-ARCH-003](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Crash/restart и lost notification |
| [REQ-ARCH-004](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Permissions integration test |
| [REQ-ARCH-005](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Подмена, truncated upload, repeated PUT |
| [REQ-ARCH-006](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Артефакт этапа M0 |
| [REQ-ARCH-007](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Architectural review и import rules |
| [REQ-ARCH-008](02_ARCHITECTURE.md) | P1 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Commit/module identity в run manifest |
| [REQ-ARCH-009](02_ARCHITECTURE.md) | P0 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Recovery tests и DB review |
| [REQ-ARCH-010](02_ARCHITECTURE.md) | P1 | TL; BB-003, BB-014, BB-031–041 | T-DATA-004, T-REL-015, T-SCH-011 | G0 / G3; Restore выбранного declared range |

## NFR: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-NFR-001](02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-001 | G6; Нагрузочный отчет с observed acceptance/refusals |
| [REQ-NFR-002](02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-002 | G6; Profiling, query plans, memory trace |
| [REQ-NFR-003](02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-003 | G2 / G3; повтор G6; Controlled crash test |
| [REQ-NFR-004](02_ARCHITECTURE.md) | P1 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-NFR-004 | G6; Полный restore drill с журналом |
| [REQ-NFR-005](02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-API-005 | G1 / G2; Static review и boundary tests |
| [REQ-NFR-006](02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-CHAIN-008, T-CHAIN-009 | G0; Lockfiles, SBOM, deployment manifest |
| [REQ-NFR-007](02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-PROTO-018, T-REL-010 | G1 / G3; Poison event и mixed batch test |
| [REQ-NFR-008](02_ARCHITECTURE.md) | P0 | QA/CH; BB-048, BB-053, BB-056, BB-058 | T-UI-001 | G4; Contract/UI integration tests |

## PROTO: 14 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-PROTO-001](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-001 | G1; Cross-language golden vectors |
| [REQ-PROTO-002](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-003 | G1; Positive/negative signature tests |
| [REQ-PROTO-003](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-008, T-PROTO-021 | G1; Fuzz offsets, padding, lengths, trailing bytes |
| [REQ-PROTO-004](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-007, T-PROTO-009 | G1; Roundtrip и boundary fixtures |
| [REQ-PROTO-005](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-CHAIN-001, T-CHAIN-005, T-REL-013 | G1; Подмены каждого уровня |
| [REQ-PROTO-006](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-014 | G1; Sequence3→1→2 и recovery |
| [REQ-PROTO-007](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-004, T-PROTO-012 | G1; Cross-batch/cross-transport duplicate |
| [REQ-PROTO-008](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-013, T-PROTO-019, T-SEC-009 | G1; Double signature и incompatible predecessor |
| [REQ-PROTO-009](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-010, T-PROTO-018, T-PROTO-021 | G1; Mixed batch test |
| [REQ-PROTO-010](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-020, T-SEC-002 | G1; Manifest tamper и schema revision tests |
| [REQ-PROTO-011](03_PROTOCOL.md) | P1 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-015, T-PROTO-016, T-PROTO-017 | G1; Missing prefix, old compatible checkpoint, conflict |
| [REQ-PROTO-012](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-PROTO-004 | G1; Publisher timeout + direct publish + duplicate |
| [REQ-PROTO-013](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-CHAIN-011 | G1; Internal call negative integration test |
| [REQ-PROTO-014](03_PROTOCOL.md) | P0 | TL/CH; BB-005–010, BB-033–034 | T-API-005 | G1; 2^53, 2^64−1, overflow, leading zeros |

## CHAIN: 12 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CHAIN-001](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-002, T-CHAIN-003 | G1 / G3; Solidity review, ABI diff, Foundry tests |
| [REQ-CHAIN-002](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-002 | G1 / G3; Zero/one/two blobs и metadata edge cases |
| [REQ-CHAIN-003](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-003 | G1 / G3; Измененный input/hash/length |
| [REQ-CHAIN-004](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-PROTO-015, T-PROTO-017 | G1 / G3; SDK/Solidity digest equality, invalid signer |
| [REQ-CHAIN-005](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Fresh deployment и startup mismatch tests |
| [REQ-CHAIN-006](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-001, T-CHAIN-008 | G1 / G3; M0 capability gate + R1 end-to-end |
| [REQ-CHAIN-007](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-004, T-CHAIN-005 | G1 / G3; Подмена canonicality и source data |
| [REQ-CHAIN-008](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-006, T-CHAIN-007 | G1 / G3; Reorg и finality alarm tests |
| [REQ-CHAIN-009](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-010, T-SCH-009 | G1 / G3; Calldata/blob/revert accounting |
| [REQ-CHAIN-010](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Clean build и bytecode compare |
| [REQ-CHAIN-011](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-CHAIN-009 | G1 / G3; Capability mismatch tests |
| [REQ-CHAIN-012](04_SMART_CONTRACTS.md) | P0 | CH; BB-001, BB-011–013, BB-024, BB-031–035 | T-REL-012, T-REL-013 | G1 / G3; Corrupt archive и false proof tests |

## SCH: 16 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SCH-001](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-001 | G2 / G7; Fake producer clock, policy update |
| [REQ-SCH-002](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-002, T-PROTO-011 | G2 / G7; Interleaved lanes и urgent descendant |
| [REQ-SCH-003](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-007 | G2 / G7; Boundary sizes, uneven payload |
| [REQ-SCH-004](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-003 | G2 / G7; Stream-sybil workload |
| [REQ-SCH-005](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-004, T-SCH-013 | G2 / G7; Saturated urgent/normal workload |
| [REQ-SCH-006](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-005 | G2 / G7; Flood, duplicate и exhausted tokens |
| [REQ-SCH-007](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-014, T-SCH-011 | G2 / G7; Replay без доступа к future trace |
| [REQ-SCH-008](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-CHAIN-010, T-SCH-009 | G2 / G7; Crossover prices, infeasible calldata |
| [REQ-SCH-009](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-009, T-SCH-010 | G2 / G7; Accounting replay |
| [REQ-SCH-010](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-008, T-REL-017 | G2 / G7; Timeout/fee bump/revert fault tests |
| [REQ-SCH-011](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-NFR-002, T-SCH-013 | G2 / G7; 100000 queue profile и starvation check |
| [REQ-SCH-012](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-UI-001 | G2 / G7; Metrics/UI/docs review |
| [REQ-SCH-013](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-SCH-011 | G2 / G7; Benchmark manifest diff |
| [REQ-SCH-014](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-SCH-006 | G2 / G7; RPC/head staleness injection |
| [REQ-SCH-015](05_SCHEDULER.md) | P0 | TL/BE; BB-028, BB-042–048 | T-REL-005 | G2 / G7; Replacement payload tamper |
| [REQ-SCH-016](05_SCHEDULER.md) | P1 | TL/BE; BB-028, BB-042–048 | T-NFR-005 | G2 / G7; Перегрузка/нехватка бюджета |

## REL: 16 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-REL-001](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-001 | G2 / G3 / G5; Crash до/после commit/sign |
| [REQ-REL-002](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-002, T-API-001 | G2 / G3 / G5; Response loss и concurrent duplicate |
| [REQ-REL-003](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-003 | G2 / G3 / G5; Crash на каждой границе отправки |
| [REQ-REL-004](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-004, T-REL-006 | G2 / G3 / G5; Lost response, чужой tx nonce |
| [REQ-REL-005](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-005 | G2 / G3 / G5; Tampered replacement и late original inclusion |
| [REQ-REL-006](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-PROTO-004 | G2 / G3 / G5; Late publisher + producer fallback |
| [REQ-REL-007](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-DATA-003 | G2 / G3 / G5; Async retrieval и restart |
| [REQ-REL-008](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-008 | G2 / G3 / G5; Commit/ACK fault injection |
| [REQ-REL-009](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-CHAIN-004, T-CHAIN-006 | G2 / G3 / G5; Included preview, unavailable data |
| [REQ-REL-010](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-009, T-REL-010 | G2 / G3 / G5; Poison event, replay, slow consumer |
| [REQ-REL-011](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-CHAIN-006, T-CHAIN-007, T-REL-017 | G2 / G3 / G5; Controlled reorg/finality contradiction |
| [REQ-REL-012](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-012, T-REL-013, T-REL-014, T-REL-015 | G2 / G3 / G5; Independent restore и missing archive |
| [REQ-REL-013](06_DELIVERY_AND_RECOVERY.md) | P1 | BE/CH; BB-021–030, BB-031–041 | T-PROTO-016, T-PROTO-017 | G2 / G3 / G5; False bound, compatible old checkpoint |
| [REQ-REL-014](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-REL-011 | G2 / G3 / G5; Commit/send ambiguity scenario |
| [REQ-REL-015](06_DELIVERY_AND_RECOVERY.md) | P1 | BE/CH; BB-021–030, BB-031–041 | T-DATA-006 | G2 / G3 / G5; Stale backup + later mined tx |
| [REQ-REL-016](06_DELIVERY_AND_RECOVERY.md) | P0 | BE/CH; BB-021–030, BB-031–041 | T-DATA-005, T-REL-017 | G2 / G3 / G5; Retention/audit review |

## DATA: 24 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-DATA-001](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-004, T-REL-015 | G2 / G5; Проверка grants и успешный reader rebuild без publisher DB |
| [REQ-DATA-002](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-API-005 | G2 / G5; Round-trip 0, 2^53±1, 2^63, 2^64−1, 2^256−1 |
| [REQ-DATA-003](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-PROTO-012 | G2 / G5; Два signature одного digest дают один event, две evidence |
| [REQ-DATA-004](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-002, T-PROTO-013 | G2 / G5; Конкурентный intake/reader ingest конфликтующих records |
| [REQ-DATA-005](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-SEC-009 | G2 / G5; Invalid signature/domain/epoch negative cases |
| [REQ-DATA-006](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-002, T-DATA-001 | G2 / G5; Crash на каждой границе транзакции; duplicate concurrency |
| [REQ-DATA-007](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-API-003 | G2 / G5; Проверка committed evidence после ответа409 |
| [REQ-DATA-008](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-SCH-008, T-REL-003 | G2 / G5; Concurrent schedulers, invariant SQL queries |
| [REQ-DATA-009](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-003 | G2 / G5; Kill-before/after-sign/send fault injection |
| [REQ-DATA-010](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-007, T-REL-006 | G2 / G5; Lease takeover и old worker race |
| [REQ-DATA-011](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-004, T-REL-005 | G2 / G5; Timeout/replacement/restart fixtures |
| [REQ-DATA-012](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-UI-001 | G2 / G5; Проверка схемы/API и комбинаций state fixtures |
| [REQ-DATA-013](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-PROTO-004, T-CHAIN-006 | G2 / G5; Reorg и повторная публикация одного event |
| [REQ-DATA-014](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-003 | G2 / G5; Restart после частичного scan/fetch |
| [REQ-DATA-015](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-CHAIN-007 | G2 / G5; Finalized ancestry mismatch fixture |
| [REQ-DATA-016](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-001 | G2 / G5; Process crash и replay business command |
| [REQ-DATA-017](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-008 | G2 / G5; Duplicate, crash-before-commit, crash-before-ACK |
| [REQ-DATA-018](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-009 | G2 / G5; Concurrent pollers, stale token, out-of-order ACK |
| [REQ-DATA-019](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-010 | G2 / G5; Десять failures, replay, recovery |
| [REQ-DATA-020](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-016 | G2 / G5; Проверка runtime configuration и crash recovery |
| [REQ-DATA-021](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-005 | G2 / G5; Review retention jobs и destructive migrations |
| [REQ-DATA-022](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-REL-012, T-REL-013 | G2 / G5; Corrupt archive, incomplete upload, retention test |
| [REQ-DATA-023](07_DATA_MODEL.md) | P0 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-005 | G2 / G5; Upgrade fresh/previous fixture, downgrade gate |
| [REQ-DATA-024](07_DATA_MODEL.md) | P1 | BE; BB-014–020, BB-021, BB-037–038 | T-DATA-006 | G2 / G5; Отдельное DR-учение по [14_DEVOPS](14_DEVOPS.md) |

## API: 24 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-API-001](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-005 | G2 / G4; Generated schema/SDK round-trip boundary fixtures |
| [REQ-API-002](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-006, T-API-007 | G2 / G4; Negative API fuzz/contract cases |
| [REQ-API-003](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-002, T-SEC-004 | G2 / G4; Scope/domain/signature matrix |
| [REQ-API-004](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-001, T-REL-002 | G2 / G4; Concurrent duplicates и connection loss при commit |
| [REQ-API-005](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-002 | G2 / G4; Missing/correct/mismatched keys |
| [REQ-API-006](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-003, T-API-004, T-API-007 | G2 / G4; Контракт каждого error row |
| [REQ-API-007](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-001 | G2 / G4; Составные status fixtures и отсутствие ложного verified |
| [REQ-API-008](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-008 | G2 / G4; Concurrent updates, expiration, tampering, scope change |
| [REQ-API-009](08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-008 | G2 / G4; >100000 matching rows и истечение TTL |
| [REQ-API-010](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-009, T-PROTO-014 | G2 / G4; Concurrent clients, missing predecessor, invalid record |
| [REQ-API-011](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-008, T-REL-009 | G2 / G4; Lost ACK, expired lease, повтор принятого ACK |
| [REQ-API-012](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-REL-010 | G2 / G4; Десять retries, replay generation, blocked next event |
| [REQ-API-013](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-009 | G2 / G4; Overflow1000, slow client, unknown Last-Event-ID |
| [REQ-API-014](08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-PROTO-015 | G2 / G4; Event signature непригодна для checkpoint и наоборот |
| [REQ-API-015](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-005 | G2 / G4; Timeout lookup и duplicate mutation |
| [REQ-API-016](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004 | G2 / G4; Viewer→owner escalation negative tests |
| [REQ-API-017](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SCH-001, T-UI-005 | G2 / G4; Old/new event policy receipts; forbidden field update |
| [REQ-API-018](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-010 | G2 / G4; Secret canaries и response/log review |
| [REQ-API-019](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-API-005, T-API-006 | G2 / G4; OpenAPI drift gate и contract suite |
| [REQ-API-020](08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-NFR-003 | G2 / G4; DB/RPC/HALT failure matrix |
| [REQ-API-021](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-007 | G2 / G4; Session fixation, timeout, role change и CSRF E2E |
| [REQ-API-022](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004, T-API-010 | G2 / G4; Lost issuance response, revoke/reissue, last owner guard |
| [REQ-API-023](08_API.md) | P0 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-UI-005, T-SCH-010 | G2 / G4; Concurrent edit, immutable validated version, budget-blocked flush |
| [REQ-API-024](08_API.md) | P1 | BE; BB-023, BB-036–037, BB-049, BB-051–052 | T-SEC-004, T-UI-004 | G2 / G4; Scoped download, sanitized export, stopped/unresolved run |

## SDK: 22 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SDK-001](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-001, T-PROTO-009 | G1 / G2 / G3; Dependency graph и shared golden vectors |
| [REQ-SDK-002](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-API-005, T-API-006 | G1 / G2 / G3; Drift check, unknown-field/uint64 fixtures |
| [REQ-SDK-003](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-001, T-PROTO-002 | G1 / G2 / G3; Wrong-domain/wrong-signing-method negative vectors |
| [REQ-SDK-004](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-008, T-PROTO-021 | G1 / G2 / G3; Malformed offset/length/trailing data fuzz |
| [REQ-SDK-005](09_SERVICES_AND_SDK.md) | P1 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-NFR-002 | G1 / G2 / G3; Instrumented100000-row tick run |
| [REQ-SDK-006](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-SCH-004, T-SCH-008 | G1 / G2 / G3; Reservation/conservation/rollback fixtures |
| [REQ-SDK-007](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003 | G1 / G2 / G3; Dependency/API review, crash fault test |
| [REQ-SDK-008](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-005, T-REL-017 | G1 / G2 / G3; Concurrent sender/replacement/reorg test |
| [REQ-SDK-009](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-004, T-REL-006 | G1 / G2 / G3; RPC timeout, old hash included, nonce consumed unknown |
| [REQ-SDK-010](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-015, T-DATA-004 | G1 / G2 / G3; Fresh reader recovery с network DB isolation |
| [REQ-SDK-011](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-001 | G1 / G2 / G3; Demo process crash на границах commit |
| [REQ-SDK-012](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-004, T-API-001 | G1 / G2 / G3; Captured HTTP bodies при500/429/timeout |
| [REQ-SDK-013](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-009 | G1 / G2 / G3; Deterministic clock/RNG tests |
| [REQ-SDK-014](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-PROTO-004 | G1 / G2 / G3; Dual-publication single local effect fixture |
| [REQ-SDK-015](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003, T-CHAIN-010 | G1 / G2 / G3; Restart после sign/send и gas-cap failure |
| [REQ-SDK-016](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-008 | G1 / G2 / G3; External transaction misuse example + integration crashes |
| [REQ-SDK-017](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-008, T-DATA-003 | G1 / G2 / G3; Lost ACK, redelivery, conflicting position |
| [REQ-SDK-018](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-CHAIN-007 | G1 / G2 / G3; API/docs review trust boundary |
| [REQ-SDK-019](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-003, T-REL-008 | G1 / G2 / G3; SIGTERM/SIGKILL restart matrix |
| [REQ-SDK-020](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-015 | G1 / G2 / G3; Clean-install end-to-end demo |
| [REQ-SDK-021](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-REL-014 | G1 / G2 / G3; >10 unavailable fetches без потери восстановимости |
| [REQ-SDK-022](09_SERVICES_AND_SDK.md) | P0 | BE; BB-005–009, BB-021–022, BB-029, BB-038 | T-CHAIN-006 | G1 / G2 / G3; Delayed finality и eventual successful result |

## SEC: 20 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-SEC-001](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Интеграционные подмены на каждой границе |
| [REQ-SEC-002](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Негативные криптографические векторы |
| [REQ-SEC-003](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка конфигурации, прав и отсутствия producer key у publisher |
| [REQ-SEC-004](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Негативные API-тесты каждой роли |
| [REQ-SEC-005](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка формата, БД, отзыва и логов |
| [REQ-SEC-006](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Browser/API-тесты session fixation, logout, cross-origin write |
| [REQ-SEC-007](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Попытка незаметной замены identity при рестарте |
| [REQ-SEC-008](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Несовпадение конфигурации с RPC |
| [REQ-SEC-009](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка максимума и значения maximum+1 |
| [REQ-SEC-010](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Fuzz corpus и oversized ABI offsets |
| [REQ-SEC-011](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка SQL grants и network policies |
| [REQ-SEC-012](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Golden vectors, испорченный setup, startup failure |
| [REQ-SEC-013](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Подмена blob, metadata, hash и object key |
| [REQ-SEC-014](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Redaction-тесты всех error paths |
| [REQ-SEC-015](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Проверка audit до и после частичного сбоя |
| [REQ-SEC-016](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Запуск prod-like с demo auth и port scan стенда |
| [REQ-SEC-017](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Fault injection; проверка запрета подписи и применения |
| [REQ-SEC-018](10_SECURITY.md) | P0 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; SSRF/path traversal/redirect сценарии |
| [REQ-SEC-019](10_SECURITY.md) | P1 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Версионированный security evidence bundle |
| [REQ-SEC-020](10_SECURITY.md) | P1 | TL/CH; BB-004, BB-049, BB-057 | T-SEC-001, T-SEC-002, T-SEC-003, T-SEC-004, T-SEC-005, T-SEC-006, T-SEC-007, T-SEC-008, T-SEC-009 | G4; Учение по компрометации ключа |

## UI: 22 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-UI-001](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Browser navigation, refresh, back/forward |
| [REQ-UI-002](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Раскрытие подключения и скриншоты источников исследования |
| [REQ-UI-003](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Смешанные статусы одного event |
| [REQ-UI-004](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Все роли и прямые API requests |
| [REQ-UI-005](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Конкурентная активация и rollback policy |
| [REQ-UI-006](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Сравнение detail до/после activation |
| [REQ-UI-007](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Pause в фазах PREPARED/SIGNED/UNKNOWN |
| [REQ-UI-008](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Повтор клика, timeout, browser reload |
| [REQ-UI-009](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Ревизия UI/API и негативный тест |
| [REQ-UI-010](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Граничные и локализованные inputs |
| [REQ-UI-011](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Mock state gallery и E2E fixtures |
| [REQ-UI-012](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Потеря уведомлений, reconnect, slow client |
| [REQ-UI-013](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; XSS fixtures и scoped role |
| [REQ-UI-014](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Dry-run errors и actual run |
| [REQ-UI-015](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Zero samples, failed repeats, CI |
| [REQ-UI-016](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Проверка manifest и redaction |
| [REQ-UI-017](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Автоматическая и ручная accessibility проверка |
| [REQ-UI-018](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Browser matrix и ручная проверка |
| [REQ-UI-019](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Storage inspection и timeout после commit |
| [REQ-UI-020](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Error state и audit correlation |
| [REQ-UI-021](11_UI.md) | P0 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Значения выше Number.MAX_SAFE_INTEGER |
| [REQ-UI-022](11_UI.md) | P1 | FE; BB-050–052 | T-UI-001, T-UI-003, T-UI-004, T-UI-005, T-UI-006 | G4; Записанные результаты E2E и visual review |

## TEST: 10 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-TEST-001](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Матрица трассировки перед выпуском. |
| [REQ-TEST-002](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Сравнение TypeScript, Solidity и сохраненных векторов. |
| [REQ-TEST-003](12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Отчет кампании и regression corpus. |
| [REQ-TEST-004](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Fault matrix, журнал транзакций, итоговое состояние. |
| [REQ-TEST-005](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Receipt, block roots, commitment и reader verification report. |
| [REQ-TEST-006](12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Compatibility manifest и positive/negative probes. |
| [REQ-TEST-007](12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Отчет нагрузки и параметры хоста. |
| [REQ-TEST-008](12_TEST_STRATEGY.md) | P1 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Сравнение eventId, lane cursors, checkpoint и бизнес-состояния. |
| [REQ-TEST-009](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Машинный итог CI и реестр дефектов. |
| [REQ-TEST-010](12_TEST_STRATEGY.md) | P0 | QA; BB-010, BB-058, BB-067–068 | T-PROTO-001, T-REL-003, T-REL-008, T-REL-015 | G1–G7; Проверка fixtures и конфигурации стенда. |

## BENCH: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-BENCH-001](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Manifest и comparison matrix. |
| [REQ-BENCH-002](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Replay access audit и тест с измененным будущим. |
| [REQ-BENCH-003](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Source field каждой серии. |
| [REQ-BENCH-004](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Сверка ledger и conservation counts. |
| [REQ-BENCH-005](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Независимый повтор на чистом стенде. |
| [REQ-BENCH-006](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Hash протокола и chronology в отчете. |
| [REQ-BENCH-007](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Полнота итоговой таблицы. |
| [REQ-BENCH-008](13_BENCHMARKS.md) | P1 | QA/TL; BB-060–066 | T-SCH-009, T-SCH-011, T-SCH-014, T-NFR-005 | G7; Раздельные acceptance и research reports. |

## OPS: 37 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-OPS-001](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Чистый checkout и build |
| [REQ-OPS-002](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Lockfile/digest audit и повторная сборка |
| [REQ-OPS-003](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; CLI smoke и bad-argument tests |
| [REQ-OPS-004](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Отсутствующие/ошибочные параметры, secret leak test |
| [REQ-OPS-005](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Запуск несовместимой комбинации flags |
| [REQ-OPS-006](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Медленный PostgreSQL, отсутствующий bucket, schema mismatch |
| [REQ-OPS-007](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Outage каждого dependency |
| [REQ-OPS-008](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; SIGTERM/SIGKILL в критических фазах |
| [REQ-OPS-009](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Migration integration suite |
| [REQ-OPS-010](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Required checks и workflow permissions |
| [REQ-OPS-011](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Полный evidence bundle |
| [REQ-OPS-012](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Unsupported-fork и unavailable-adapter fixtures |
| [REQ-OPS-013](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Проверка содержимого release bundle |
| [REQ-OPS-014](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Label budget test и secret redaction |
| [REQ-OPS-015](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Инъекции отказов и проверка срабатывания |
| [REQ-OPS-016](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Retention job dry-run и protected-range test |
| [REQ-OPS-017](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Проверка archive inventory и deletion plan |
| [REQ-OPS-018](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Restore в чистое окружение |
| [REQ-OPS-019](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Протокол двух разных учений |
| [REQ-OPS-020](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Повтор, race и timeout CLI/API |
| [REQ-OPS-021](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Ревизия команд и negative tests |
| [REQ-OPS-022](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Нагрузочная приемка reference host |
| [REQ-OPS-023](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Репетиция обновления и возврата |
| [REQ-OPS-024](14_DEVOPS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Export verification и оборванный run |
| [REQ-OPS-025](14_DEVOPS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Full roundtrip на реальном EL+CL/testnet |
| [REQ-OPS-031](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Timeout после принятия RPC и crash после send |
| [REQ-OPS-032](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Недостаточная fee, queued higher nonces |
| [REQ-OPS-033](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Остановка heads и рассинхронизация RPC |
| [REQ-OPS-034](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Reorg fixtures и conflicting finalized hash |
| [REQ-OPS-035](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Повреждение, удаление primary copy |
| [REQ-OPS-036](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Поздний predecessor и невосстановимый разрыв |
| [REQ-OPS-037](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Два валидно подписанных event одной позиции |
| [REQ-OPS-038](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Disconnect/disk-full/commit uncertainty |
| [REQ-OPS-039](15_RUNBOOKS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Чистая машина/volumes и verified backup |
| [REQ-OPS-040](15_RUNBOOKS.md) | P1 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Producer и publisher key compromise exercises |
| [REQ-OPS-041](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Удаление reader index в тестовом deployment |
| [REQ-OPS-042](15_RUNBOOKS.md) | P0 | CH; BB-002–004, BB-053–059, BB-069 | T-NFR-003, T-DATA-005, T-DATA-006, T-REL-017 | G0 / G5 / G8; Crash после consumer commit до ACK |

## ACC: 8 требований

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-ACC-001](16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Release manifest и CI provenance. |
| [REQ-ACC-002](16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Test reports и defect register. |
| [REQ-ACC-003](16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; A2 и A8 в выбранном scope, сетевой аудит зависимостей. |
| [REQ-ACC-004](16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; G5/G6 evidence. |
| [REQ-ACC-005](16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; G7 и независимый replay. |
| [REQ-ACC-006](16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Compatibility manifest и UI/API states. |
| [REQ-ACC-007](16_ACCEPTANCE.md) | P1 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Чистая установка другим исполнителем. |
| [REQ-ACC-008](16_ACCEPTANCE.md) | P0 | TL/QA; BB-067–070 | T-CHAIN-001, T-REL-015, T-NFR-001, T-NFR-004 | G0–G8; Подписанный внутри проекта acceptance record. |

## Полнота и использование

При подготовке архива проверены уникальность 314 деклараций и наличие соответствующей строки матрицы для каждой из них, а также существование всех упомянутых здесь T-IDs. Это проверка документа, не выполнение 137 сценариев. Для code review используются также инварианты [приложения A](../appendices/A_GLOSSARY.md).

В цепочке «REQ → issue → code → test → run → evidence → gate» настоящее ТЗ задает первые два звена и план теста. Последующие звенья заполняются при разработке и не должны создаваться фиктивными ссылками.

## APP: 18 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-APP-001](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-001 | G2/G4/G8 + C1/C3; T-APP-001, schema review |
| [REQ-APP-002](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-002 | G2/G4/G8 + C1/C3; T-APP-002, screenshot flow |
| [REQ-APP-003](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-003 | G2/G4/G8 + C1/C3; T-APP-003, SQL evidence без ручной подмены UI |
| [REQ-APP-004](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-004 | G2/G4/G8 + C1/C3; T-APP-004 |
| [REQ-APP-005](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-005 | G2/G4/G8 + C1/C3; T-APP-005 |
| [REQ-APP-006](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-006 | G2/G4/G8 + C1/C3; T-APP-006, crash boundaries |
| [REQ-APP-007](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-007 | G2/G4/G8 + C1/C3; T-APP-007, original protocol vectors |
| [REQ-APP-008](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-008 | G2/G4/G8 + C1/C3; T-APP-008 |
| [REQ-APP-009](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-003, T-APP-005 | G2/G4/G8 + C1/C3; T-APP-003, T-APP-005 |
| [REQ-APP-010](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-009 | G2/G4/G8 + C1/C3; T-APP-009 |
| [REQ-APP-011](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-010 | G2/G4/G8 + C1/C3; T-APP-010 |
| [REQ-APP-012](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-011 | G2/G4/G8 + C1/C3; T-APP-011 |
| [REQ-APP-013](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-012 | G2/G4/G8 + C1/C3; T-APP-012 |
| [REQ-APP-014](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-001, T-APP-006 | G2/G4/G8 + C1/C3; T-APP-001, T-APP-006, restore review |
| [REQ-APP-015](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-009, T-COURSE-005 | G2/G4/G8 + C1/C3; T-APP-009, T-COURSE-005 |
| [REQ-APP-016](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-COURSE-009, T-APP-002 | G2/G4/G8 + C1/C3; T-COURSE-009, T-APP-002 |
| [REQ-APP-017](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-006, T-APP-008 | G2/G4/G8 + C1/C3; T-APP-006, T-APP-008 |
| [REQ-APP-018](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/FE/QA; BB-073–076, BB-081 | T-APP-007, T-APP-010, T-COURSE-010 | G2/G4/G8 + C1/C3; T-APP-007, T-APP-010, T-COURSE-010 |

## CLOUD: 18 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-CLOUD-001](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-001 | G4/G5/G8 + C1/C3; T-CLOUD-001 |
| [REQ-CLOUD-002](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-002 | G4/G5/G8 + C1/C3; T-CLOUD-002, migration/schema review |
| [REQ-CLOUD-003](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-003 | G4/G5/G8 + C1/C3; T-CLOUD-003 |
| [REQ-CLOUD-004](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-004 | G4/G5/G8 + C1/C3; T-CLOUD-004 |
| [REQ-CLOUD-005](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-005 | G4/G5/G8 + C1/C3; T-CLOUD-005 |
| [REQ-CLOUD-006](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-006 | G4/G5/G8 + C1/C3; T-CLOUD-006 |
| [REQ-CLOUD-007](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-007 | G4/G5/G8 + C1/C3; T-CLOUD-007 |
| [REQ-CLOUD-008](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-008, T-COURSE-011 | G4/G5/G8 + C1/C3; T-CLOUD-008, T-COURSE-011 |
| [REQ-CLOUD-009](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-009 | G4/G5/G8 + C1/C3; T-CLOUD-009 |
| [REQ-CLOUD-010](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-010 |
| [REQ-CLOUD-011](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-004, T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-004, T-CLOUD-010 |
| [REQ-CLOUD-012](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-010 | G4/G5/G8 + C1/C3; T-CLOUD-010 |
| [REQ-CLOUD-013](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-003, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-003, T-CLOUD-012 |
| [REQ-CLOUD-014](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-011 | G4/G5/G8 + C1/C3; T-CLOUD-011 |
| [REQ-CLOUD-015](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-002, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-002, T-CLOUD-012 |
| [REQ-CLOUD-016](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-008 | G4/G5/G8 + C1/C3; T-CLOUD-008, deployment review |
| [REQ-CLOUD-017](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-009, T-CLOUD-012 | G4/G5/G8 + C1/C3; T-CLOUD-009, T-CLOUD-012 |
| [REQ-CLOUD-018](24_LOCAL_CRUD_AND_CLOUD.md) | P1 | BE/CH/FE/QA; BB-077–082 | T-CLOUD-001, T-CLOUD-008, T-COURSE-011 | G4/G5/G8 + C1/C3; T-CLOUD-001, T-CLOUD-008, T-COURSE-011 |

## COURSE: 20 требований адаптации v1.1

| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |
|---|---|---|---|---|
| [REQ-COURSE-001](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001, T-COURSE-004, T-COURSE-008, T-COURSE-009, T-COURSE-010, T-COURSE-011, T-COURSE-012 | C0–C5; C5 заполняется по факту; R1 acceptance record G0–G8 и учебная матрица C0–C5; ни один обязательный критерий не скрыт как N/A. |
| [REQ-COURSE-002](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001, T-COURSE-012 | C0–C5; C5 заполняется по факту; Course metadata, подтверждение темы/слота и актуальный календарь; C0 и C5. |
| [REQ-COURSE-003](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Структурная проверка DOCX/PDF; T-COURSE-001. |
| [REQ-COURSE-004](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Сверка бланка с официальным источником, реквизитов с course metadata и первой страницы PDF; T-COURSE-001. |
| [REQ-COURSE-005](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Переход по каждой записи оглавления в итоговом файле и сверка с физической страницей; T-COURSE-001. |
| [REQ-COURSE-006](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-002 | C0–C5; C5 заполняется по факту; Каждая задача связана с разделом реализации, evidence и выводом; T-COURSE-002. |
| [REQ-COURSE-007](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-003 | C0–C5; C5 заполняется по факту; Проверка матрицы аналогов и границ новизны; T-COURSE-003. |
| [REQ-COURSE-008](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-004 | C0–C5; C5 заполняется по факту; UML class и sequence из приложения E отражают текущий release; T-COURSE-004. |
| [REQ-COURSE-009](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-004 | C0–C5; C5 заполняется по факту; Схемы отчёта совпадают с migrations и docs/07/24; T-COURSE-004. |
| [REQ-COURSE-010](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-008, T-COURSE-009 | C0–C5; C5 заполняется по факту; Визуальная проверка и навигационная обходная сессия; T-COURSE-008 и T-COURSE-009. |
| [REQ-COURSE-011](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-005 | C0–C5; C5 заполняется по факту; Новый проверяющий выполняет инструкцию без устных дополнений; T-COURSE-005. |
| [REQ-COURSE-012](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-010 | C0–C5; C5 заполняется по факту; Пошаговый UI-сценарий, локальная persistence проверка и отрицательный кейс после публикации; T-COURSE-010. |
| [REQ-COURSE-013](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-011 | C0–C5; C5 заполняется по факту; Два устройства, сведения о remote deployment без секретов, correlation/revision evidence и fault cases; T-COURSE-011. |
| [REQ-COURSE-014](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-005 | C0–C5; C5 заполняется по факту; Screenshot index, release/config references и ручная сверка каждого шага; T-COURSE-005. |
| [REQ-COURSE-015](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-006 | C0–C5; C5 заполняется по факту; Goal-to-result matrix и ссылки на evidence; T-COURSE-006. |
| [REQ-COURSE-016](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-007 | C0–C5; C5 заполняется по факту; Reference map между инженерными S-ID и нумерацией отчёта, проверка каждой ссылки; T-COURSE-007. |
| [REQ-COURSE-017](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-007 | C0–C5; C5 заполняется по факту; Сверка code excerpts с release tree и secret scan; T-COURSE-007. |
| [REQ-COURSE-018](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-001 | C0–C5; C5 заполняется по факту; Formatting checklist и постраничный review; T-COURSE-001. |
| [REQ-COURSE-019](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-012 | C0–C5; C5 заполняется по факту; Rehearsal record, launch rehearsal и T-COURSE-012; подтверждения реальной защиты заполняются отдельно. |
| [REQ-COURSE-020](22_COURSEWORK_ALIGNMENT.md) | P1 | TL/FE/QA; BB-071–072, BB-083–088 | T-COURSE-003, T-COURSE-006, T-COURSE-012 | C0–C5; C5 заполняется по факту; Evidence audit, disclosure ограничений и корректный grading sheet; T-COURSE-003, T-COURSE-006 и T-COURSE-012. |

Все дополнительные строки также PLANNED. Привязка COURSE к12критериям/баллам/страницамPDF и конкретнымEV/SC приведена в22/F. Программные T-APP/CLOUD не заменяют ручной review отчёта и live defense. Внешний C5 не блокирует построение проверенного технического release; факт защиты не выводится из PASS CI.
