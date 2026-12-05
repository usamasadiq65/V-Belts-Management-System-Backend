live link: https://f-mulbscs-065--vbelts.us-east.modal.run/

# V-Belts backend

Express and Prisma API for the V-Belts inventory and sales application. The deployment schema targets PostgreSQL (including Neon).

## Local development

Copy `.env.example` to `.env`, set a PostgreSQL `DATABASE_URL` and a private `JWT_SECRET` of at least 32 characters, then install and run:

```sh
pnpm install
pnpm run prisma:generate
pnpm dev
```

The API does not change the database schema on startup. Use `pnpm run prisma:migrate:deploy` only after reviewing the pending migration and backing up the database. Avoid `prisma:db:push` against production.

Create an initial admin only after setting `ADMIN_USERNAME` and `ADMIN_PASSWORD`, then run `pnpm run admin:ensure`. There is no built-in default password. Keep `.env`, database exports, and customer/supplier/payment data outside Git. The SQLite importer requires both `IMPORT_SNAPSHOT_PATH` and `ALLOW_DATA_REPLACE=true`; it deletes target records before importing and is not part of deployment.

The API applies authentication throttling and security headers. Login throttling is process-local; for a multi-instance deployment, add a shared rate limit at the gateway. See [README_MODAL.md](README_MODAL.md) for the Modal setup and additive Neon migration.
