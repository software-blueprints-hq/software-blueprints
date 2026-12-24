## When to use it

Use it to run the database and cache on your own computer while you develop.

Don't use it in production. The password is public, there are no backups, and everything is on one machine.

## Start and stop

```bash
docker compose up -d --wait
docker compose down
```

`--wait` returns when both services are ready, so a script can run migrations straight after it. `down` keeps your data. To delete the data as well, use `docker compose down --volumes`.

## Connect

| From | Postgres | Redis |
|---|---|---|
| Your computer | `postgresql://app:app@localhost:5432/app` | `redis://localhost:6379` |
| Another service in this file | `postgresql://app:app@postgres:5432/app` | `redis://redis:6379` |

```bash
docker compose exec postgres psql -U app
docker compose exec redis redis-cli
```

## What to change

- **A port is already in use:** set `POSTGRES_PORT` or `REDIS_PORT` in a `.env` file next to `compose.yaml`.
- **Only one of the two:** delete the other service and its volume.
- **Postgres version:** use the one you run in production. A volume created by one major version won't start with another, so export your data first. For version 17 or older, change the volume path to `/var/lib/postgresql/data`.
- **Your app in the same file:** make it wait for the database:

```yaml
depends_on:
  postgres:
    condition: service_healthy
```
