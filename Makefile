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
STAND_WORKSPACE ?=
CAMPAIGN = python3 -B scripts/ops-campaign.py $(if $(strip $(STAND_WORKSPACE)),--workspace "$(STAND_WORKSPACE)",)

.PHONY: run run-status demo-stop help install build setup up migrate start resume dev stop status logs down legacy-down setup-code check test test-contracts

help:
	@printf '%s\n' \
	  'BlobBus build and run commands' \
	  '' \
	  '  make setup       Install dependencies, build the project, start storage services and apply migrations' \
	  '  make start       Start a fresh full demo with Electra, workspaces and Tailscale' \
	  '  make resume      Restart in the background with saved data after make stop' \
	  '  make start TAILSCALE=0  Run the full demo on localhost only' \
	  '  make setup-code  Get the setup code for the first administrator' \
	  '  make status      Show the running service status' \
	  '  make logs        Show the last 100 lines of the local-demo launcher log' \
	  '  make run         Start or resume all 5024 simulation groups in the background' \
	  '  make stop        Pause the campaign and wait for saved progress (otherwise stop the demo)' \
	  '  make run-status  Show campaign progress and speed (FORMAT=json for scripts)' \
	  '  make demo-stop   Stop the application and containers and keep demo data' \
	  '  make down        Remove the coursework local-demo containers, volumes and local state' \
	  '  make legacy-down LEGACY_PROJECTS=...  Remove the specified legacy demo projects' \
	  '' \
	  '  make install     Install dependencies from the lockfile' \
	  '  make build       Build the entire project' \
	  '  make up          Start PostgreSQL and archive storage' \
	  '  make migrate     Apply database migrations' \
	  '  make check       Check types, lint the code and validate the documentation' \
	  '  make test        Run unit and regression tests' \
	  '  make test-contracts  Run the Foundry contract tests' \
	  '' \
	  'WARNING: start and down delete data only for the built-in coursework local-demo.' \
	  'Other profiles and explicit configurations retain their usual lifecycle.' \
	  'For another profile, run make start PROFILE=local-full CONFIG=/path/to/profile.json'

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
	@printf '%s\n' 'Setup complete. Run make start for a fresh demo or make resume to keep existing data.' 'Once the service reports READY, run make setup-code in the same terminal.'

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

demo-stop:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs stop

down:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs down

legacy-down:
	$(COURSEWORK_ENV) $(NODE) packages/ops/src/coursework-demo.mjs legacy-down $(LEGACY_PROJECTS)
else
logs:
	@printf '%s\n' 'make logs is available only for the default coursework local-demo' >&2; exit 2

start:
	$(START_ENV) $(PNPM) dev -- $(PROFILE_FLAGS)

resume: start

demo-stop:
	$(NODE) packages/ops/src/dev.ts stop $(PROFILE_FLAGS)

down:
	$(MAKE) demo-stop
	$(PNPM) infra:down -- $(PROFILE_FLAGS)

legacy-down:
	@printf '%s\n' 'legacy-down is available only for the default local-demo' >&2; exit 2
endif

run:
	@$(CAMPAIGN) start

run-status:
	@$(CAMPAIGN) status --format "$(or $(FORMAT),text)"

stop:
	@if [ "$(PROFILE)" = local-demo ] && [ -z "$(strip $(CONFIG)$(BB_CONFIG_FILE))" ]; then \
	  result=0; $(CAMPAIGN) pause || result=$$?; \
	  if [ "$$result" != 3 ]; then exit "$$result"; fi; \
	fi; \
	$(MAKE) --no-print-directory demo-stop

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
