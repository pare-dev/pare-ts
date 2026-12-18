.PHONY: typecheck build test cover dogfood check

NPM ?= npm

typecheck:
	$(NPM) run typecheck

build:
	$(NPM) run build

test: build
	$(NPM) test

cover: build
	$(NPM) run cover

dogfood: build
	$(NPM) run dogfood

check: typecheck build test cover dogfood
