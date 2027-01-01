# One place to change the Go version
FROM --platform=$BUILDPLATFORM golang:1.27.5-trixie AS build
WORKDIR /src

# Downloaded again only when the dependencies change
COPY go.mod go.sum* ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download

COPY . .
# Set by Docker, so one Dockerfile builds for both Intel and ARM servers
ARG TARGETOS TARGETARCH
# CGO_ENABLED=0 makes a program that needs no system libraries
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
  CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /out/app .

# Final image: the program, TLS certificates and time zones. No shell and no admin rights.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/app /app
EXPOSE 8080

# There is no curl in this image, so the program checks itself. See the page for the code.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=1s CMD ["/app", "-health"]

ENTRYPOINT ["/app"]
