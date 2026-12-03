#!/bin/sh
set -eu

# Normalize accidental whitespace around URI query-parameter names only.
# This fixes e.g. "channel_binding =require" without printing or exposing credentials.
normalize_database_url() {
  printf '%s' "$1" | sed -E 's/([?&][^=?&]+)[[:space:]]+=/\x5c1=/g'
}
SRC="$(normalize_database_url "$MOBFLOW_SOURCE_DATABASE_URL")"
DST="$(normalize_database_url "$MOBFLOW_TARGET_DATABASE_URL")"

# Pin each secret to the exact Neon compute endpoint BEFORE opening a connection.
SRC_HOST="$(printf '%s\n' "$SRC" | sed -E 's#^[^@]*@([^:/?]+).*#\x5c1#')"
DST_HOST="$(printf '%s\n' "$DST" | sed -E 's#^[^@]*@([^:/?]+).*#\x5c1#')"
EXPECTED_SRC_HOST="ep-royal-silence-bdg5v3mp.c-8.us-east-2.aws.neon.tech"
EXPECTED_DST_HOST="ep-royal-sound-beiho7cq.c-9.us-east-2.aws.neon.tech"
case "$SRC_HOST" in
  "$EXPECTED_SRC_HOST"|"ep-royal-silence-bdg5v3mp-pooler.c-8.us-east-2.aws.neon.tech") ;;
  *) echo "Source Neon endpoint mismatch; expected the approved source project/production branch. Aborting."; exit 1 ;;
esac
case "$DST_HOST" in
  "$EXPECTED_DST_HOST"|"ep-royal-sound-beiho7cq-pooler.c-9.us-east-2.aws.neon.tech") ;;
  *) echo "Target Neon endpoint mismatch; expected the approved PDV Production project/production branch. Aborting."; exit 1 ;;
esac

SRC_DB="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c 'SELECT current_database()')"
DST_DB="$(psql "$DST" -XAtq -v ON_ERROR_STOP=1 -c 'SELECT current_database()')"
[ "$SRC_DB" = "mobflow_pdv_prod" ] || { echo "Source database mismatch; aborting."; exit 1; }
[ "$DST_DB" = "mobflow_pdv_prod" ] || { echo "Target database mismatch; aborting."; exit 1; }
echo "Neon endpoint identity verified: source and PDV Production target."

COMPANY_COUNT="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM public.companies')"
PRODUCT_COUNT="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM public.products')"
PROFILE_COUNT="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM public.profiles')"
[ "$COMPANY_COUNT" = "1" ] || { echo "Unexpected source company count; aborting."; exit 1; }
[ "$PRODUCT_COUNT" -gt 0 ] || { echo "Source catalog is empty; aborting."; exit 1; }
[ "$PROFILE_COUNT" -gt 0 ] || { echo "Source profiles are empty; aborting."; exit 1; }
echo "Source verified: companies=$COMPANY_COUNT products=$PRODUCT_COUNT profiles=$PROFILE_COUNT"

TABLES="account_allowlist admin_billing_settings app_state auth_identity_links cash_movements cash_sessions companies manager_password_recovery_tokens manager_security manager_security_by_account mobflow_admin_security_access_audit mobflow_auth_security_events mobflow_auth_security_state mobflow_legacy_backfill_runs mobflow_login_audit_events mobflow_realtime_signals mobflow_subscription_payment_events mobflow_sync_counters mobflow_sync_events product_barcodes products profiles promotion_sync_devices promotions receivable_payments sale_items sale_payments sales stock_movements"
for table in $TABLES; do
  COUNT="$(psql "$DST" -XAtq -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM public.$table")"
  [ "$COUNT" = "0" ] || { echo "Target public.$table is not empty; aborting without overwriting."; exit 1; }
done
for table in company_deletion_audit company_deletion_jobs; do
  COUNT="$(psql "$DST" -XAtq -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM admin_internal.$table")"
  [ "$COUNT" = "0" ] || { echo "Target admin_internal.$table is not empty; aborting without overwriting."; exit 1; }
done
echo "Production target is empty for all source tables."

# The root profile (id = account_id) must be inserted first because the target
# has immediate self-referencing foreign keys. All original UUIDs are retained.
psql "$SRC" -XAtq -v ON_ERROR_STOP=1 \
  -c "SELECT coalesce(json_agg(to_jsonb(p) ORDER BY (p.id = p.account_id) DESC, p.id)::text, '[]') FROM public.profiles p" \
  > /tmp/mobflow-profiles.json
[ -s /tmp/mobflow-profiles.json ] || { echo "Could not export profiles."; exit 1; }
PROFILE_JSON="$(cat /tmp/mobflow-profiles.json)"
PROFILE_JSON_ESCAPED="$(printf "%s" "$PROFILE_JSON" | sed "s/'/''/g")"

pg_dump "$SRC" \
  --data-only --no-owner --no-privileges \
  --schema=public --schema=admin_internal \
  --exclude-table-data=public.profiles \
  --format=plain > /tmp/mobflow-production-data.sql
[ -s /tmp/mobflow-production-data.sql ] || { echo "The source dump is empty."; exit 1; }

{
  printf "INSERT INTO public.profiles SELECT p.* FROM jsonb_array_elements('%s'::jsonb) WITH ORDINALITY AS e(value, ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::public.profiles, e.value) AS p ORDER BY e.ord;\n" "$PROFILE_JSON_ESCAPED"
  cat /tmp/mobflow-production-data.sql
} > /tmp/mobflow-restore.sql

# Single transaction: any FK, unique, or data error rolls back the entire import.
psql "$DST" -X -1 -v ON_ERROR_STOP=1 -f /tmp/mobflow-restore.sql
echo "Relational restore committed."

# Compare count + order-independent row fingerprint for every source table.
for table in $TABLES; do
  SQL="SELECT count(*)::text || '|' || md5(coalesce(string_agg(md5(to_jsonb(t)::text), '' ORDER BY md5(to_jsonb(t)::text)),'')) FROM public.$table t"
  SOURCE_RESULT="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c "$SQL")"
  TARGET_RESULT="$(psql "$DST" -XAtq -v ON_ERROR_STOP=1 -c "$SQL")"
  [ "$SOURCE_RESULT" = "$TARGET_RESULT" ] || {
    echo "RECONCILIATION FAILED: public.$table source and target differ."
    echo "source_count|fingerprint=$SOURCE_RESULT"
    echo "target_count|fingerprint=$TARGET_RESULT"
    exit 1
  }
  echo "OK public.$table: $SOURCE_RESULT"
done

for table in company_deletion_audit company_deletion_jobs; do
  SQL="SELECT count(*)::text || '|' || md5(coalesce(string_agg(md5(to_jsonb(t)::text), '' ORDER BY md5(to_jsonb(t)::text)),'')) FROM admin_internal.$table t"
  SOURCE_RESULT="$(psql "$SRC" -XAtq -v ON_ERROR_STOP=1 -c "$SQL")"
  TARGET_RESULT="$(psql "$DST" -XAtq -v ON_ERROR_STOP=1 -c "$SQL")"
  [ "$SOURCE_RESULT" = "$TARGET_RESULT" ] || { echo "RECONCILIATION FAILED: admin_internal.$table"; exit 1; }
  echo "OK admin_internal.$table: $SOURCE_RESULT"
done

echo "SUCCESS: all relational table counts and row fingerprints match."
