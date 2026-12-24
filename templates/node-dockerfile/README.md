## When to use it

Use it for a web service or worker written in JavaScript or TypeScript that uses npm.

Don't use it as it is for Next.js, which has its own output format, or for a monorepo, where the build needs files from several packages.

## What your project needs

- A `package-lock.json`. `npm ci` stops without one.
- At least one runtime dependency. Without any, delete the `node_modules` copy line.
- A server that listens on the `PORT` variable and answers `GET /health` with status 200.
- A `SIGTERM` handler, so that stopping the container finishes open requests:

```js
process.on('SIGTERM', () => server.close(() => process.exit(0)));
```

## What to change

- **Output folder and start file:** the Dockerfile expects a `build` script that writes `dist/server.js`. If you have no build step, change both `dist` paths to your source folder, such as `src`.
- **No web server:** for a worker, delete the `EXPOSE` and `HEALTHCHECK` lines.
- **Kubernetes:** it ignores `HEALTHCHECK`, so set its own probes. See [Health Checks & Graceful Shutdown](/docs/devops/graceful-shutdown/overview).

## Build and run it

```bash
docker build -t my-app .
docker run --rm -p 3000:3000 my-app
```

Pass secrets when the container starts, for example with `--env-file .env`. Never copy them into the image.
