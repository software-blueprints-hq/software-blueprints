## When to use it

Use it for a Python web service, such as one built with FastAPI or Starlette.

## What your project needs

- A `pyproject.toml` and `uv.lock`, with `uvicorn` as a dependency. To move from a `requirements.txt`:

```bash
uv init --bare
uv add -r requirements.txt
```

- Your code in a folder named `app`, with the application object at `app.main:app`.
- A `GET /health` route that answers with status 200:

```python
@app.get("/health")
def health():
    return {"status": "ok"}
```

## What to change

- **Folder or framework:** change the `COPY app` line and the last `CMD` line to match your project.
- **Packages that need a compiler or system library:** install the build tools in the build stage. Install libraries the app needs while running in the final stage.
- **Kubernetes:** it ignores `HEALTHCHECK`, so set its own probes. See [Health Checks & Graceful Shutdown](/docs/devops/graceful-shutdown/overview).

## Build and run it

```bash
docker build -t my-app .
docker run --rm -p 8000:8000 my-app
```

Pass secrets when the container starts, for example with `--env-file .env`. Never copy them into the image.
