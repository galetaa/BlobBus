# Кандидат 78ee25a на приватной Electra

Сборка 29 ноября 2026 года связывает исходники коммита `78ee25a045712d1d5334f5e93a2c5436db013a1f`, исполняемые файлы шести приложений, Next.js, Registry, конфигурацию BB-1, два lockfile и миграции семи хранилищ. В архиве 1 327 файлов, перечисленных в манифесте. После извлечения проверяющий получил `INTEGRITY_VERIFIED`, exit 0. Техническая приёмка R1 вернула `BLOCKED`, exit 6. [Архив](candidate.tar.gz) · [Проверка целостности](integrity.json) · [Результат R1](decision.json)

| Что сверять | SHA-256 |
| --- | --- |
| Архив для передачи | `2280dbd5525cf7c5a587f8f6545fd25d6e8dddce534f1b30753fbd2803e765e2` |
| Пин release.json для проверяющего | `9d2de3f1ec05543f18e879b9bd087aaa5e54c790fe8357ef0da7d1f00afa55b5` |
| Индекс файлов build | `345161ebfc99f1627ad60523ff9790fa152849286e910bcd7b28462f4b7718d3` |

В этой сети M0-проба отправила по одной транзакции calldata и blob. Она получила blob через Beacon API и проверила KZG. При проверке архива инструмент заново собрал 131 072 байта фиксированного тестового blob, сверил commitment, proof, versioned hash, SHA-256 содержимого и сопоставил обе квитанции с deployment manifest. Проверка Registry сверила исходники контракта и OpenZeppelin с compiler metadata, ABI и deployed code с полным исходным артефактом. Архивы обоих кандидатов используют один исходный Foundry-артефакт с одинаковым SHA-256. [Матрица и обе квитанции](capabilities.json) · [Deployment manifest](deployment.json) · [Считанные квитанция и код Registry](registry-observation.json) · [Исходный артефакт](../release-candidate-electra/deployment-artifact.json)

Продуктовый прогон в этой же сети опубликовал BLOB в блоке 11. Независимый reader подтвердил данные и дождался финализации. Consumer создал локальную бизнес-запись, зафиксировал cursor 1 и получил ACK; после расчёта расходов денежный резерв равен нулю. Перезапуск сохранил черновик, пользовательскую сессию и контексты. Для этого прогона запускались сервисы из рабочей копии `86cca74`. Исходники приложений, пакетов, контрактов и fixtures, lockfile и Node pin совпали с `78ee25a` по Git. Распакованный архив проверялся отдельно. [Проверенные состояния и идентификаторы транзакции, события и локального commit](application.json)

При сборке прошли шесть TypeScript-проверок protocol vectors и шесть контрактных тестов Foundry. Отдельный тест проверил повтор миграций PostgreSQL/SQLite. [Названия проверок и привязка к сборке](build-checks.json)

Для повторной проверки подготовьте рабочую копию по [руководству по выпуску](../../../scripts/release/README.md). Из корня репозитория выполните команды.

```sh
evidence=infra/evidence/release-electra-78ee25a
candidate=$(mktemp -d)
printf '%s  %s\n' 2280dbd5525cf7c5a587f8f6545fd25d6e8dddce534f1b30753fbd2803e765e2 "$evidence/candidate.tar.gz" | sha256sum -c -
tar -xzf "$evidence/candidate.tar.gz" -C "$candidate"
pnpm --silent release:verify --bundle "$candidate" --integrity-only \
  --sha256 9d2de3f1ec05543f18e879b9bd087aaa5e54c790fe8357ef0da7d1f00afa55b5 \
  --capabilities "$evidence/capabilities.json" --registry-observation "$evidence/registry-observation.json" \
  --deployment-artifact infra/evidence/release-candidate-electra/deployment-artifact.json
```

В отрицательных проверках изменены, среди прочего, зависимость SBOM и хеш исходника Registry внутри metadata. При повторно вычисленных внешних пинах обе проверки обнаружили несоответствие. Полный перечень проверок извлечённого кандидата сохранён в отчёте. [Отчёт](qualification.json)

Для G6 требуются нормативные нагрузочные измерения на reference SSD. Для CLOUD остаются приёмка с двух устройств и восстановление настоящего remote PostgreSQL. Для G7 требуется независимый replay с решением проверяющего. Статусы C0–C5 ведутся отдельно. [Полные tick на малой очереди](../scheduler-full-tick/README.md) · [Нагрузка на admission](../admission-performance.md) · [Cloud и рабочие пространства](../workspace-profile.md) · [Протокол replay](../benchmark-publication/README.md) · [Учебные gates](../../../coursework/evidence/gates.json)
