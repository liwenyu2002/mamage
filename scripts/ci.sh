#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

server_regressions=(
  apps/server/scripts/migration_schema_checks.test.js
  apps/server/scripts/test_library_audit_cli.js
  apps/server/scripts/test_library_download_stream.js
  apps/server/scripts/test_cos_upload_file_stream.js
  apps/server/scripts/test_direct_video_cancelled_cleanup.js
  apps/server/scripts/test_photo_search_cancellation.js
  apps/server/scripts/test_project_preview_projection.js
  apps/server/scripts/test_library_transfer_access.js
  apps/server/scripts/verify_container_runtime.test.js
  apps/server/scripts/test_account_merge.js
  apps/server/scripts/test_article_import.js
  apps/server/scripts/test_direct_video_upload_recovery.js
  apps/server/scripts/test_video_render_history.js
  apps/server/scripts/test_video_publications.js
  apps/server/scripts/test_news_auto_references.js
  apps/server/scripts/test_news_material_review.js
  apps/server/scripts/test_news_publications.js
  apps/server/scripts/test_news_no_emoji.js
  apps/server/scripts/test_news_reference_provenance.js
  apps/server/scripts/test_news_sandbox.js
  apps/server/scripts/test_project_preview_route.js
  apps/server/scripts/test_project_previews.js
  apps/server/scripts/test_album_photo_media_scope.js
  apps/server/scripts/test_similarity_groups.js
  apps/server/scripts/test_style_extract.js
  apps/server/scripts/test_wechat_article_source.js
  apps/server/scripts/test_wechat_college_collection.js
  apps/server/scripts/test_wechat_content_template.js
  apps/server/scripts/test_wechat_content_template_routes.js
  apps/server/scripts/test_wechat_monitor.js
  apps/server/scripts/test_wechat_monitor_schedule.js
  apps/server/scripts/test_workspace_join.js
  apps/server/scripts/test_dao_contracts.js
  apps/server/scripts/test_ai_news_queue.js
  apps/server/scripts/test_job_lock.js
  apps/server/scripts/test_project_read_scope.js
  apps/server/scripts/test_public_find_me_expiry.js
  apps/server/scripts/test_activity_assets.js
  apps/server/scripts/test_activity_image_cancellation.js
  apps/server/scripts/test_album_desktop_catalog_dao.js
  apps/server/scripts/test_auth_identity_queries.js
  apps/server/scripts/test_faces_query_scope.js
  apps/server/scripts/test_news_article_workflow.js
  apps/server/scripts/test_news_recovery_evidence.js
  apps/server/scripts/test_news_channel_capabilities.js
  apps/server/scripts/test_news_preview_renderer.js
  apps/server/scripts/test_photo_delivery_integration.js
  apps/server/scripts/test_photo_route_queries.js
  apps/server/scripts/test_photo_detail_access.js
  apps/server/scripts/test_photo_station_items.js
  apps/server/scripts/test_stream_search_media_scope.js
  apps/server/scripts/test_photo_upload_receipts.js
  apps/server/scripts/test_seed_channel_templates.js
  apps/server/scripts/test_wechat_photo_recovery.js
  apps/server/scripts/test_project_queries.js
  apps/server/scripts/test_similarity_groups_scope.js
  apps/server/scripts/test_upload_external_import_queries.js
  apps/server/scripts/test_external_import_pacing.js
  apps/server/scripts/test_external_import_polling.js
  apps/server/scripts/test_wechat_monitor_lists.js
)
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$PWD/.local/playwright}"

if [[ ${1:-} == --server-regressions ]]; then
  exec node --test "${server_regressions[@]}"
fi

npm run lint
npm --prefix apps/web run typecheck
node --test deploy/docker/check-api-base.test.cjs scripts/development/database-bootstrap.test.cjs scripts/engineering-guards.test.mjs scripts/verify-workspace-db.test.cjs scripts/verify-release-backup.test.cjs scripts/verify-release-restore-matrix.test.cjs scripts/maintenance-release-preflight.test.cjs "${server_regressions[@]}" apps/web/scripts/test-photo-api-contracts.cjs
node scripts/audit-inline-sql.mjs
node scripts/gen-auth-matrix.mjs --check
npm test
if [[ ${1:-} != --skip-build ]]; then
  MAMAGE_CHECK_WEB_BUDGETS=1 npm run build
fi
