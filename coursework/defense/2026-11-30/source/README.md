# Исходники презентации BlobBus

Презентация адаптирует предоставленный пользователем файл `prez.pptx`: сохранены
11 слайдов, размер 12192000 × 6858000 EMU (16:9), master/layout, жёлто-белая палитра,
встроенные Montserrat, Montserrat ExtraBold и Montserrat Light, размеры шрифтов,
позиции и отступы существующих текстовых блоков, таблиц, схем и нижних колонтитулов.

## Состав

- `reference.pptx` — исходный пользовательский образец, необходимый для точного
  воспроизведения темы и встроенных шрифтов.
- `build/content.mjs` — текст слайдов, редактируемые таблицы и заметки докладчика
  со ссылками на исходный код и проверенные свидетельства.
- `build/build_blobbus.mjs` — сборка через JavaScript API `@oai/artifact-tool`.
- `build/finalize_blobbus.mjs` — проверка пакета, геометрии, шрифтов, таблиц,
  диаграммы и встроенной книги с данными; запись отдельного итогового PPTX.
- `build/screenshots.json` и `assets/` — реальные снимки интерфейса и их штатное
  кадрирование внутри PowerPoint. Содержимое снимков не перерисовывается.
- `build/verification.json` — результаты итоговой проверки кода и ссылки на логи.
- `benchmark_chart_evidence.json` — точные значения диаграммы и их происхождение.
- `evidence/` — исходные файлы сравнения W1-01 с сохранёнными SHA-256.

## Сборка в среде с Artifact Tool

Сборка использует штатные переменные среды `CODEX_PRIMARY_RUNTIME_NODE`,
`CODEX_PRIMARY_RUNTIME_NODE_MODULES`, `CODEX_PRIMARY_RUNTIME_PYTHON` и
`CODEX_PRIMARY_RUNTIME`. Путь к навыку Presentations можно передать через
`PRESENTATIONS_SKILL_DIR`.

```bash
ln -s "$CODEX_PRIMARY_RUNTIME_NODE_MODULES" build/node_modules
BLOBBUS_SLIDE_FINAL=1 "$CODEX_PRIMARY_RUNTIME_NODE" build/build_blobbus.mjs
RUNTIME_NODE="$CODEX_PRIMARY_RUNTIME_NODE" \
RUNTIME_NODE_MODULES="$CODEX_PRIMARY_RUNTIME_NODE_MODULES" \
RUNTIME_BIN_DIR="$CODEX_PRIMARY_RUNTIME/dependencies/bin/override" \
RUNTIME_PYTHON="$CODEX_PRIMARY_RUNTIME_PYTHON" \
"$CODEX_PRIMARY_RUNTIME_NODE" build/finalize_blobbus.mjs
```

Повторная финализация не перезаписывает существующий результат. Для новой версии
задайте другое абсолютное имя через `BLOBBUS_SLIDE_OUTPUT`.

Для обычного редактирования готового PPTX эти средства не требуются: текст,
таблицы, диаграмма и архитектурные схемы остаются объектами презентации.

## Смысл численных результатов

Диаграмма показывает **медиану по 20 независимым запускам условного p95 задержки
от принятия события до RPC**, в секундах. Это историческая модель
`bb1-core-sender-v1`, сценарий W1-01, псевдослучайные данные, три ценовые трассы.
Задержка до включения, финализации и применения — другие показатели.

Итоговая денежная стоимость в этих данных имеет состояние `UNRESOLVED`;
слайд не заявляет доказанную экономию. Исходные данные HTR из шаблона удалены.
Встроенная книга диаграммы — новый снимок именно данных BlobBus; она не
представляется исходной исследовательской книгой пользователя.
