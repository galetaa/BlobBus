.DEFAULT_GOAL := help
SHELL := /bin/sh

PNPM ?= pnpm
NODE ?= node
PROFILE ?= local-demo
DEMO_SCENARIO ?= outbox
DEMO_RUN_ID ?=
DEMO_PORT ?= 3000
TAILSCALE ?= 0
TAILSCALE_HOST ?=
CONFIG ?=
PROFILE_FLAGS = --profile "$(PROFILE)" $(if $(strip $(CONFIG)),--config "$(CONFIG)",) --json
LOCAL_HTTP = $(if $(filter local-demo,$(PROFILE)),true,false)
# The disposable main fixture has one stable installation identity.
# Explicit/custom profiles keep the old, non-destructive lifecycle.
MAIN_DEMO := 0
ifeq ($(PROFILE),local-demo)
ifeq ($(if $(wildcard .git),$(shell git symbolic-ref -q HEAD 2>/dev/null)),refs/heads/main)
ifeq ($(strip $(CONFIG)$(BB_CONFIG_FILE)$(filter-out $(HOME)/.local/state/blobbus-main,$(BB_INFRA_STATE_DIR))),)
MAIN_DEMO := 1
override export BB_INFRA_STATE_DIR := $(HOME)/.local/state/blobbus-main
override export BB_MAIN_DEMO_PORT := $(DEMO_PORT)
endif
endif
endif
DEMO_ENV = BB_COURSEWORK_PNPM="$(PNPM)" BB_COURSEWORK_NODE="$(NODE)"
START_ENV = BB_ALLOW_LOCAL_HTTP="$(LOCAL_HTTP)" BB_TAILSCALE_HTTP="$(if $(filter 1,$(TAILSCALE)),true,false)" BB_TAILSCALE_HOST="$(TAILSCALE_HOST)"
LEGACY_PROJECTS ?=
STAND_WORKSPACE ?=
CAMPAIGN = python3 -B scripts/stand/campaign_service.py $(if $(strip $(STAND_WORKSPACE)),--workspace "$(STAND_WORKSPACE)",)

.PHONY: run run-status demo-stop help install build setup up migrate start resume dev stop status logs down legacy-down setup-code check test test-contracts demo

help:
	@printf '%s\n' \
	  'BlobBus build and run commands' \
	  '' \
	  '  make setup       Install dependencies, build the project, start storage services and apply migrations' \
	  '  make start       Build and reset the demo, load sample data and return once the background service is ready' \
	  '  make resume      Restart in the background with saved data after make stop' \
	  '  make start TAILSCALE=1  Expose the dashboard directly on its port over Tailscale' \
	  '  make start DEMO_PORT=3100  Use a different dashboard port' \
	  '  make setup-code  Get the setup code for the first administrator' \
	  '  make status      Show the running service status' \
	  '  make logs        Show the last 100 lines of the local-demo launcher log' \
	  '  make run         Start or resume all 5024 simulation groups in the background' \
	  '  make stop        Pause the campaign and wait for saved progress (otherwise stop the demo)' \
	  '  make run-status  Show campaign progress and speed (FORMAT=json for scripts)' \
	  '  make demo-stop   Stop the application and containers and keep demo data' \
	  '  make down        Remove the main local-demo containers, volumes and local state' \
	  '  make legacy-down LEGACY_PROJECTS=...  Remove the specified legacy demo projects' \
	  '' \
	  '  make install     Install dependencies from the lockfile' \
	  '  make build       Build the entire project' \
	  '  make up          Start PostgreSQL and archive storage' \
	  '  make migrate     Apply database migrations' \
	  '  make check       Check types, lint the code and validate the documentation' \
	  '  make test        Run unit and regression tests' \
	  '  make test-contracts  Run the Foundry contract tests' \
	  '  make demo        Run the CRUD demo and publish once using BB_OPS_SESSION_FILE' \
	  '' \
	  'WARNING: start and down delete data only for the built-in local-demo on main.' \
	  'In an unpacked release without .git, run make setup and then make start in the current terminal.' \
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

ifeq ($(MAIN_DEMO),1)
start:
	$(DEMO_ENV) $(START_ENV) $(NODE) packages/ops/src/coursework-demo.mjs start

resume:
	$(DEMO_ENV) $(START_ENV) $(NODE) packages/ops/src/coursework-demo.mjs resume

logs:
	@tail -n 100 "$(BB_INFRA_STATE_DIR)/local-demo/apps/launcher.log"

demo-stop:
	$(DEMO_ENV) $(NODE) packages/ops/src/coursework-demo.mjs stop

down:
	$(DEMO_ENV) $(NODE) packages/ops/src/coursework-demo.mjs down

legacy-down:
	$(DEMO_ENV) $(NODE) packages/ops/src/coursework-demo.mjs legacy-down $(LEGACY_PROJECTS)
else
logs:
	@printf '%s\n' 'make logs is available only for the default local-demo on main' >&2; exit 2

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

demo:
	$(PNPM) demo:run -- $(PROFILE_FLAGS) --scenario "$(DEMO_SCENARIO)" $(if $(strip $(DEMO_RUN_ID)),--run-id "$(DEMO_RUN_ID)",)
