# V-Belts backend

Express and Prisma API for the V-Belts inventory and sales application.

## Local configuration

Copy `.env.example` to `.env` and provide a private `JWT_SECRET`, database URL, and frontend origin. The frontend and backend must use the same JWT secret. Keep `.env` private and never commit it. Use at least 32 random characters for a new deployment secret; this repository does not generate or rotate secrets for you.

From this directory, install dependencies, create/update the local schema, and start the API:

```sh
pnpm install
pnpm run prisma:prepare
pnpm dev
```

Create the initial admin only after setting `ADMIN_USERNAME` and `ADMIN_PASSWORD`, then run `pnpm run admin:ensure`. There is no built-in default password. Local SQLite files and generated exports may contain customer, supplier, and payment data; keep them outside Git. A previous revision included a generated export containing its source database URL. Replace that database credential if it is still valid. Do not deploy older revisions that contained a default admin password or JWT fallback. If a production installation used an old default, replace its credentials before public exposure.

`pnpm run db:export:postgres` writes `prisma/postgres-export.json`, which is ignored by Git. Store that file securely and remove it when no longer needed. The SQLite importer is destructive: it requires both `IMPORT_SNAPSHOT_PATH` and `ALLOW_DATA_REPLACE=true`, and deletes existing records before importing. Back up the target database and verify the snapshot before use.

The API applies login throttling and security headers. Login throttling is process-local; deployments with multiple backend instances should also enforce rate limits at their reverse proxy or shared gateway. This app uses SQLite, so it does not provide network database TLS; protect the host and local database file with operating-system access controls.
