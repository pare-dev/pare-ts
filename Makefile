.PHONY: typecheck build test dogfood check

NPM ?= npm

typecheck:
	$(NPM) run typecheck

build:
	$(NPM) run build

test: build
	$(NPM) test

# Placeholder until Batch B/C land
dogfood:
	$(NPM) run dogfood

check: typecheck build test dogfood
