.DEFAULT_GOAL := help
SHELL := /bin/sh

PNPM ?= pnpm
NODE ?= node
PROFILE ?= local-demo
TAILSCALE_HOST ?=
CONFIG ?=
PROFILE_FLAGS = --profile "$(PROFILE)" $(if $(strip $(CONFIG)),--config "$(CONFIG)",) --json
LOCAL_HTTP = $(if $(filter local-demo,$(PROFILE)),true,false)
# The disposable coursework fixture has one stable installation identity.
# Explicit/custom profiles keep the old, non-destructive lifecycle.
COURSEWORK_DEMO := 0
ifeq ($(PROFILE),local-demo)
ifeq ($(strip $(CONFIG)$(BB_CONFIG_FILE)),)
COURSEWORK_DEMO := 1
TAILSCALE ?= 1
override export BB_INFRA_STATE_DIR := $(HOME)/.local/state/blobbus-coursework
endif
endif
TAILSCALE ?= 0
COURSEWORK_ENV = BB_COURSEWORK_PNPM="$(PNPM)" BB_COURSEWORK_NODE="$(NODE)"
START_ENV = BB_ALLOW_LOCAL_HTTP="$(LOCAL_HTTP)" BB_TAILSCALE_HTTP="$(if $(filter 1,$(TAILSCALE)),true,false)" BB_TAILSCALE_HOST="$(TAILSCALE_HOST)"
LEGACY_PROJECTS ?=

.PHONY: help install build setup up migrate start resume dev stop status logs down legacy-down setup-code check test test-contracts

help:
	@printf '%s\n' \
	  'BlobBus — сборка и запуск' \
	  '' \
	  '  make setup       Установить зависимости, собрать, поднять хранилища и применить миграции' \
	  '  make start       Новый полный стенд с Electra, рабочими пространствами и Tailscale' \
	  '  make resume      Фоновый запуск с сохранёнными данными (после make stop)' \
	  '  make start TAILSCALE=0  Полный стенд только на localhost' \
	  '  make setup-code  Получить код создания первого администратора' \
	  '  make status      Показать состояние запущенного сервиса' \
	  '  make logs        Последние 100 строк журнала запуска local-demo' \
	  '  make stop        Остановить приложение и контейнеры, сохранить данные local-demo' \
	  '  make down        Удалить контейнеры, volumes и состояние курсового local-demo' \
	  '  make legacy-down LEGACY_PROJECTS=...  Разовая очистка выбранных старых demo-проектов' \
	  '' \
	  '  make install     Установить зависимости по lockfile' \
	  '  make build       Собрать весь проект' \
	  '  make up          Запустить PostgreSQL и архивное хранилище' \
	  '  make migrate     Применить штатные миграции' \
	  '  make check       Проверить типы, линтер и документацию' \
	  '  make test        Запустить модульные и регрессионные тесты' \
	  '  make test-contracts  Запустить контрактные тесты Foundry' \
	  '' \
	  'ВНИМАНИЕ: start/down удаляют данные только встроенного курсового local-demo.' \
	  'Другие или явно заданные профили сохраняют прежнюю семантику.' \
	  'Другой профиль: make start PROFILE=local-full CONFIG=/path/to/profile.json'

install:
	$(PNPM) install --frozen-lockfile

build:
	$(PNPM) build

# Recursive recipes preserve the required order even when the caller uses make -j.
setup:
	$(MAKE) install
	$(MAKE) build
	$(MAKE) up
	$(MAKE) migrate
	@printf '%s\n' 'Подготовка завершена. make start — чистый демонстрационный стенд; make resume — сохранение данных.' 'После READY выполните make setup-code в том же терминале.'

up:
	$(PNPM) infra:up -- $(PROFILE_FLAGS)

migrate:
	$(PNPM) db:migrate -- $(PROFILE_FLAGS)

ifeq ($(COURSEWORK_DEMO),1)
start:
	$(COURSEWORK_ENV) $(START_ENV) $(NODE) packages/ops/src/coursework-demo.mjs start

resume:
	$(COURSEWORK_ENV) $(START_ENV) $(NODE) packages/ops/src/coursework-demo.mjs resume

logs:
	@tail -n 100 "$(BB_INFRA_STATE_DIR)/local-demo/apps/launcher.log"

stop:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs stop

down:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs down

legacy-down:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs legacy-down $(LEGACY_PROJECTS)
else
logs:
	@printf '%s\n' 'make logs предназначен для стандартного курсового local-demo' >&2; exit 2

start:
	$(START_ENV) $(PNPM) dev -- $(PROFILE_FLAGS)

resume: start

stop:
	$(NODE) packages/ops/src/dev.ts stop $(PROFILE_FLAGS)

down:
	$(MAKE) stop
	$(PNPM) infra:down -- $(PROFILE_FLAGS)

legacy-down:
	@printf '%s\n' 'legacy-down разрешён только для стандартного local-demo' >&2; exit 2
endif

dev: resume

status:
	$(NODE) packages/ops/src/dev.ts status $(PROFILE_FLAGS)

setup-code:
	@$(NODE) packages/ops/src/dev.ts setup-code $(PROFILE_FLAGS)

check:
	$(PNPM) lint
	$(PNPM) typecheck
	$(PNPM) docs:check

test:
	$(PNPM) test:unit

test-contracts:
	$(PNPM) test:contracts
