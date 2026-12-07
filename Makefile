# Commu. GOTOOLCHAIN=local keeps the build on the installed Go (1.25.x) instead of silently downloading another.
export GOTOOLCHAIN=local
VERSION := $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build dev test vet clean

build:
	CGO_ENABLED=0 go build -trimpath -ldflags '$(LDFLAGS)' -o commu ./cmd/commu

# Linux/amd64 binary for the server
build-linux:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags '$(LDFLAGS)' -o commu-linux-amd64 ./cmd/commu

dev: build
	COMMU_DEV_MODE=true COMMU_DATA_DIR=./data COMMU_GATE_PASSWORD=dev COMMU_SECRET=dev-secret-dev-secret-dev-secret-0000 ./commu

test:
	go vet ./...
	go test -race -count=1 ./...
	cd web/public && node --test js/ 2>/dev/null || true

clean:
	rm -f commu commu-linux-amd64
