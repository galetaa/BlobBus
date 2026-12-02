# Проверка безопасности main — 30 ноября 2026 года

Финальный [полный scan](final-main-all-1/result.json) выполнен Trivy 0.76.2 с закреплённым binary SHA-256 и базой от 30 ноября 2026 года. `sourcesAndDatabaseUnchanged=true`: source inventory и база не менялись во время выполнения. Отчёты содержат только redacted findings; совпавшие секретные bytes не публикуются.

| Область | Результат | Наблюдение |
|---|---|---|
| Source, production + development dependencies | PASSED | 305 packages, 0 vulnerability findings, 0 secret findings |
| Закреплённый MinIO | FAILED | 441 HIGH/CRITICAL findings |
| Закреплённый Geth | FAILED | 75 HIGH/CRITICAL findings |
| Закреплённый PostgreSQL | FAILED | 145 HIGH/CRITICAL findings, 1 embedded snakeoil-key finding |
| Закреплённый Lighthouse | FAILED | 9 HIGH/CRITICAL findings |
| Закреплённый genesis generator | BLOCKED | Registry input unavailable |
| Полный gate | BLOCKED | Неполное покрытие registry и подтверждённые блокирующие findings остальных образов |

Числа — package/location findings, не количество уникальных CVE. Source-only PASS не закрывает container gate и не является общей гарантией безопасности.

## Происхождение

`final-main-all-1/source-pins.json` закрепляет bytes рабочей копии до помещения результата самого scan в Git. Последующие изменения отчётов, checksum manifests и delivery records имеют собственную provenance. Исходные application/runtime modules после финальных core/browser проверок не менялись. Циклического заявления, что scanner проверил собственный ещё не созданный результат, нет.

Сохранены прежние `pinned-images`, `historical-source-before-final-freeze` и `candidate-scans`. Последний исторический candidate run имеет общий `BLOCKED/SCAN_INPUT_CHANGED`: его отдельные immutable image findings пригодны как диагностические наблюдения, но он не объявляется успешно квалифицированной заменой. Доступные кандидаты PostgreSQL 17.12-alpine3.24, Geth v1.17.10 и Lighthouse v8.3.3 также имели 33/4/2 блокирующие findings.

`candidates.json` и `dependencies-before.json` сохраняют исходные сведения. Старые отрицательные результаты не редактировались. Application dependencies исправлены в lockfile; production контейнеры не переключались на непроверенные версии. Native MinIO prerequisite отдельно записан в [локальном dossier](../main-verification-2026-11-30/prior-checks/main-minio-prerequisite.json).

## Воспроизведение и следующий gate

Команды и fail-closed правила находятся в [scripts/security/README.md](../../../scripts/security/README.md). Для promotion нужны исправленные точные digests, полный новый scan и фактическая квалификация PostgreSQL/S3/EL/CL на них. Исключения findings и обход системных запретов не применялись.

`SHA256SUMS` закрепляет все публичные файлы этого каталога, кроме самого checksum manifest.
