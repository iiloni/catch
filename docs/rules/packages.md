---
paths:
  - "**/package.json"
  - "pnpm-lock.yaml"
  - "pnpm-workspace.yaml"
  - "docker-compose*.yml"
---

# Packages, dependencies and Compose files

- A new workspace package needs its own `node_modules` volume in `docker-compose.dev.yml`,
  or the container will install dependencies into the bind-mounted checkout.
- `docker-compose.yml` runs the published image and has no `build:` for the app. The dev
  override and `docker-compose.build.yml` (building a checkout in production) add one.
