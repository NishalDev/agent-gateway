CREATE TABLE api_keys(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('app', 'approver')),
    key_hash TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ
);

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;

CREATE FUNCTION find_api_key(hash TEXT)
RETURNS TABLE (id uuid, tenant_id uuid, name TEXT, role TEXT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT k.id, k.tenant_id, k.name, k.role
    FROM public.api_keys k
    WHERE k.key_hash = hash AND k.revoked_at IS NULL
$$;

REVOKE EXECUTE ON FUNCTION find_api_key(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_api_key(TEXT) TO app_user;

UPDATE pending_actions SET status = 'rejected', decided_at = NOW() WHERE status = 'pending';
