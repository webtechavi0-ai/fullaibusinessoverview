# Run the backend in Docker

From the backend directory, start your Docker engine (Colima on this Mac). Use the existing backend `.env`, or copy `.env.example` to `.env` and configure your providers. The build context includes the runtime JavaScript and npm manifests. The container receives provider settings at startup.

```sh
npm run docker:build
npm run docker:start
```

The dashboard and Live Talk use the same local port as the native backend. Stop any native backend already using port 3001 before starting the container. Check the API from another terminal with `curl http://127.0.0.1:3001/api/projects`. Stop the container with Ctrl+C or `docker stop fullai-backend`.

Docker stores project and chat history in the named volume `fullai-backend-data`. The first container starts with a fresh database. To bring over existing history, stop the native backend, then run the following **before the first container start**, after building the image. The backup command includes committed SQLite journal data. The import requires an empty destination.

```sh
(
  set -eu
  backup_dir=$(mktemp -d)
  trap 'rm -f "$backup_dir/projects.sqlite"; rmdir "$backup_dir"' EXIT
  sqlite3 projects.sqlite ".backup '$backup_dir/projects.sqlite'"
  docker run --rm -i -v fullai-backend-data:/app/data fullai-backend \
    sh -ec 'set -C; cat > /app/data/projects.sqlite' < "$backup_dir/projects.sqlite"
)
```

For host-based Ollama, set `OLLAMA_BASE_URL` to an address reachable from the container (for example `http://host.lima.internal:11434` on Colima or `http://host.docker.internal:11434` on Docker Desktop). Ollama must listen on an interface reachable at that address.

For projects using `SDLC_PROJECTS_FILE`, the manifest, repository and release-hook paths must be mounted at paths visible inside the container. The default setup runs the API and Live Talk. The optional Docker-based QA runner needs its own Docker access and a candidate-workspace path shared with that engine. The native backend can still use the existing host runner configuration.
