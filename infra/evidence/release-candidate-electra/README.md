# Проверка кандидата на приватной Electra

29 ноября 2026 года сборка коммита `7f71f951e75472f375f62e704e882d6c0f3f286d` и независимая проверка извлечённого архива завершились успешно. В пакет вошли 1 320 файлов. Семь временных баз применили 74 версии миграций, включая общие SQL-файлы в нескольких схемах. Повторный запуск сохранил версии. [Архив кандидата](candidate.tar.gz) · [Результат проверки](integrity.json)

Для прогона создана отдельная приватная сеть с chainId 4311928. EL вернул квитанцию развёртывания Registry и код по его адресу. Проверка подтвердила адрес, block hash, EIP-712 domain и соответствие закреплённому артефакту. В этой же сети M0-проба отправила calldata и blob, затем получила 131 072 байта через CL и проверила KZG. Сеть остановлена. [Квитанция и код](registry-observation.json) · [Deployment manifest](deployment.json) · [Результаты M0](capabilities.json) · [Исходный артефакт Foundry](deployment-artifact.json)

Архив содержит `release.json` с пином `26818653c87b689777efae34ad42be4d88ac8ff5c7f04787cfcfaf1fbd3172a1`. Варианты с посторонним genesis, отсутствующей calldata-транзакцией, другим runtime bytecode и reverted receipt дали `INVALID`. Отдельно проверены подмены исходников, сборки, конфигурации, лицензионного файла, журнала миграций и символьная ссылка. [Хеш архива и 13 проверок](qualification.json)

После устанавливаемых по lockfile зависимостей и сборки инструментов проверяющего выполните из корня репозитория следующие команды.

```sh
evidence=infra/evidence/release-candidate-electra
candidate=$(mktemp -d)
sha256sum "$evidence/candidate.tar.gz"
tar -xzf "$evidence/candidate.tar.gz" -C "$candidate"
pnpm --silent release:verify --bundle "$candidate" \
  --sha256 26818653c87b689777efae34ad42be4d88ac8ff5c7f04787cfcfaf1fbd3172a1 --integrity-only \
  --capabilities "$evidence/capabilities.json" --registry-observation "$evidence/registry-observation.json" \
  --deployment-artifact "$evidence/deployment-artifact.json"
```

Решение R1 при том же комплекте вернуло `BLOCKED`, exit 6. Для решения нужны подписанный acceptance record, его независимо переданный пин и доверенный публичный ключ проверяющего. В составе прогона отсутствуют измерения G6 на целевом SSD, приёмка настоящей remote cloud БД и независимый исследовательский replay. [Результат R1](decision.json) · [Руководство](../../../scripts/release/README.md)
