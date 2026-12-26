#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

npm --prefix apps/web run lint
npm --prefix apps/server run lint
npm --prefix apps/web run typecheck
node --test scripts/engineering-guards.test.mjs apps/server/scripts/test_dao_contracts.js \
  apps/server/scripts/test_ai_news_queue.js apps/server/scripts/test_project_read_scope.js \
  apps/server/scripts/test_public_find_me_expiry.js apps/web/scripts/test-photo-api-contracts.cjs
node scripts/audit-inline-sql.mjs
node scripts/gen-auth-matrix.mjs --check
npm test
MAMAGE_CHECK_WEB_BUDGETS=1 npm run build
