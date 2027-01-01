## When to use it

Use it for a web service written in Go. The final image holds little more than your program, and has no shell for an attacker to use.

Don't use it as it is if your program needs cgo, for example for the `mattn/go-sqlite3` driver. It needs system libraries that this image doesn't have.

## What your project needs

- A `go.mod` at the top of the repository.
- A server on port 8080 that answers `GET /health` with status 200, can check itself, and finishes open requests when it is stopped:

```go
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	// "app -health" is what the Dockerfile's HEALTHCHECK runs
	if len(os.Args) > 1 && os.Args[1] == "-health" {
		client := http.Client{Timeout: 2 * time.Second}
		res, err := client.Get("http://127.0.0.1:8080/health")
		if err != nil || res.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		return
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	})
	server := &http.Server{Addr: ":8080", Handler: mux, ReadHeaderTimeout: 5 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	<-ctx.Done()
	timeout, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := server.Shutdown(timeout); err != nil {
		log.Fatal(err)
	}
}
```

## What to change

- **Where `main` is:** the last `.` in the `go build` line is the top folder. For a `cmd` layout, write `./cmd/server`.
- **Files read while running**, such as templates or migrations: put them in the program with `go:embed`. Otherwise copy them in the final stage.
- **Kubernetes:** it ignores `HEALTHCHECK`, so set its own probes. See [Health Checks & Graceful Shutdown](/docs/devops/graceful-shutdown/overview).

## Build and run it

```bash
docker build -t my-app .
docker run --rm -p 8080:8080 my-app
```

Build for Intel and ARM servers at once, and push the result:

```bash
docker buildx build --platform linux/amd64,linux/arm64 -t registry.example.com/my-app --push .
```

## Look inside without a shell

`docker exec my-app sh` fails, because there is no shell. Use `docker logs`, or `docker debug` if you have Docker Desktop. In Kubernetes, use `kubectl debug`.

The long `sha256` value fixes the exact base image. Dependabot updates it, and the Go version, if you add `package-ecosystem: docker` to `dependabot.yml`.
