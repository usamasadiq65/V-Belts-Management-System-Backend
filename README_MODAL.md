# Deploy the V-Belts API on Modal

This deployment uses the existing Neon PostgreSQL database. It never resets or replaces records. Do not run `prisma db push` against a production database.

## Prepare Modal secrets

Install and authenticate the Modal CLI in your local environment, then create a Modal secret named `vbelts-backend` with these keys:

- `DATABASE_URL`: the existing Neon connection string, with SSL enabled as required by Neon.
- `JWT_SECRET`: a private random value of at least 32 characters.
- `FRONTEND_ORIGIN`: the deployed frontend origin (set after the first frontend deployment; the app proxy does not expose database credentials to the browser).

Set `BACKEND_API_URL` in a Modal secret named `vbelts-frontend` to the backend URL followed by `/api`.

## Review the additive database migration

The migration at `prisma/migrations/20261111000000_add_missing_application_fields/migration.sql` only adds nullable columns, a defaulted invoice-number column, and indexes. It assigns sequential invoice numbers only to existing miscellaneous sales whose new number is zero. It does not drop tables, delete rows, or replace the database.

Back up Neon using its provider tools before applying any schema change. Review the generated plan and only then run:

```sh
npm run prisma:migrate:deploy
```

This is an explicit one-time migration step. Container startup does not run schema changes.

## Deploy

From this directory, deploy the API entrypoint:

```sh
modal deploy modal_app.py
```

The app exposes `/api/health`. Keep the Modal secret values private and never put them in a checked-in `.env` file.
