# Чистая сборка и отдельная установка main

Кандидат построен из `c0f64e49fe51b77e957face29f78cdd66ce7a39c` в новом каталоге, без использования прежнего workspace build. Полный [qualification record](qualification/qualification.json) и [описание среды](qualification/README.md) содержат фактические команды, время, exit codes, toolchain fingerprints и ограничения.

## Наблюдаемые результаты

| Этап | Результат |
|---|---|
| Clean frozen offline install корня и M0, build, crypto, vectors, contracts, SBOM/config/migrations | PREPARED; 2151 manifest members |
| Независимая проверка состава, источников, lockfiles, compiled exports, конфигурации и migration ledgers | INTEGRITY_VERIFIED |
| Отдельная установка source + build без Git history | PASSED; 2138 установленных files неизменны до/после install и exercises |
| Actual production Next/BFF browser, desktop + mobile | 1/1 PASS, 44.138 s |
| Full backup, KZG/raw archive, writer barrier и STOPPED/DENY_ALL restore | 2/2 PASS, 10.414 s |
| Полная приёмка R1 | BLOCKED, exit 6: fixture profile и отсутствие dossier/pin/trusted reviewer |

`release.json` SHA-256: `221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7`.

Build SHA-256: `c43849313086116155562f2ee6b7ced16adb9fe6223421b6de266b7c206d8894`.

Точная копия manifest: [qualification/candidate-release.json](qualification/candidate-release.json). Исходный кандидат не редактируется после проверки и поставляется отдельным архивом. Здесь нет runtime databases, connection credentials или реального пользовательского содержимого. UI outputs относятся к синтетическому тестовому сценарию.

## Привязка к предыдущим измерениям

[Code equivalence](code-equivalence.json) подтверждает, что все 191 files финального NFR runtime `a1a310f…` побайтно совпадают с соответствующими files чистой сборки. Из 796 files inventory основного тестового прогона после него изменён только явный список включаемых evidence; он дополнен уже полученными результатами. Application/test modules не изменены.

Полные 100000/600 и 600-second измерения остаются привязаны к прежнему `eebc018…`; logging-only delta не даёт основания переименовать их в measurements нового runtime. Reference-host qualification остаётся открытой.

[Независимый аудит состава c0](committed-packaging-audit.json) подтвердил ровно 345 main evidence files, recovery baseline и сохранённые frozen/course bytes. Последующий Git commit добавляет этот dossier, обновлённые отчёты, status и evidence-input inventory; он не меняет runtime, lockfile, тесты или normative thresholds. Полный source ZIP и Git bundle содержат этот дополнительный commit; бинарный candidate сохраняет исходный `c0f64e49`.

## Границы проверки

Это автоматическое воспроизведение в изолированных каталогах на том же host, не независимая human clean-room acceptance. PostgreSQL использует настоящий TCP/SCRAM; live EL/CL и S3 в этом прогоне не квалифицировались. Solidity 0.8.30 исполнялся через solc-js wrapper, Chromium — доступный 143 вместо pinned Playwright 145. Эти свойства включены в toolchain/result files.

`SHA256SUMS` закрепляет все файлы этого dossier, кроме самого root manifest; nested qualification manifest сохранён без изменений.
