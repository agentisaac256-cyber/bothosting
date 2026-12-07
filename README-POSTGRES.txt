Upload these 8 files to GitHub (same folders), then redeploy.

Railway -> jexhost -> Variables:
  DATABASE_URL = ${{Postgres.DATABASE_URL}}

(No Volume needed on jexhost. Your data stays in the Postgres service.)
Deploy logs should show:  [db] PostgreSQL ready (...) - N user(s)
