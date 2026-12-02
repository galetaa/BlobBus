.DEFAULT_GOAL := help
SHELL := /bin/sh

PNPM ?= pnpm
NODE ?= node
PROFILE ?= local-demo
CONFIG ?=
DEMO_SCENARIO ?= outbox
DEMO_RUN_ID ?=
PROFILE_FLAGS = --profile "$(PROFILE)" $(if $(strip $(CONFIG)),--config "$(CONFIG)",) --json
LOCAL_HTTP = $(if $(filter local-demo,$(PROFILE)),true,false)

.PHONY: help install build setup up migrate start dev stop status down setup-code check test test-contracts demo

help:
	@printf '%s\n' \
	  'BlobBus — сборка и запуск' \
	  '' \
	  '  make setup       Установить зависимости, собрать, поднять хранилища и применить миграции' \
	  '  make start       Собрать приложения и запустить сервис; Ctrl+C для остановки' \
	  '  make setup-code  Получить код создания первого администратора' \
	  '  make status      Показать состояние запущенного сервиса' \
	  '  make stop        Корректно остановить процессы приложения' \
	  '  make down        Остановить приложение и хранилища, сохранив данные' \
	  '' \
	  '  make install     Установить зависимости по lockfile' \
	  '  make build       Собрать весь проект' \
	  '  make up          Запустить PostgreSQL и архивное хранилище' \
	  '  make migrate     Применить штатные миграции' \
	  '  make check       Проверить типы, линтер и документацию' \
	  '  make test        Запустить модульные и регрессионные тесты' \
	  '  make test-contracts  Запустить контрактные тесты Foundry' \
	  '  make demo        Выполнить реальный CRUD и однократную публикацию; нужен BB_OPS_SESSION_FILE' \
	  '' \
	  'По умолчанию PROFILE=local-demo. Другой профиль: make start PROFILE=local-full CONFIG=/path/to/profile.json'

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
	@printf '%s\n' 'Подготовка завершена. Выполните make start, откройте адрес сервиса и создайте администратора.' 'Для кода первоначальной настройки откройте второй терминал и выполните make setup-code.'

up:
	$(PNPM) infra:up -- $(PROFILE_FLAGS)

migrate:
	$(PNPM) db:migrate -- $(PROFILE_FLAGS)

start:
	BB_ALLOW_LOCAL_HTTP="$(LOCAL_HTTP)" $(PNPM) dev -- $(PROFILE_FLAGS)

dev: start

stop:
	$(NODE) packages/ops/src/dev.ts stop $(PROFILE_FLAGS)

status:
	$(NODE) packages/ops/src/dev.ts status $(PROFILE_FLAGS)

down:
	$(MAKE) stop
	$(PNPM) infra:down -- $(PROFILE_FLAGS)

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

demo:
	$(PNPM) demo:run -- $(PROFILE_FLAGS) --scenario "$(DEMO_SCENARIO)" $(if $(strip $(DEMO_RUN_ID)),--run-id "$(DEMO_RUN_ID)",)
