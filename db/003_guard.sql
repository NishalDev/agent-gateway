CREATE TABLE pending_actions(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    sql_text TEXT NOT NULL,
    args JSONB NOT NULL DEFAULT '[]'::jsonb,
    sql_hash TEXT NOT NULL CHECK (sql_hash ~ '^[0-9a-f]{64}$'),
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at TIMESTAMPTZ,

    CONSTRAINT valid_status CHECK (status IN('pending', 'approved', 'rejected', 'executed'))
);

GRANT SELECT, INSERT ON TABLE pending_actions to app_user;
GRANT UPDATE (status, decided_at) ON TABLE pending_actions TO app_user;

ALTER TABLE pending_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_actions FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON pending_actions USING (tenant_id = NULLIF(current_setting('app.tenant_id',true), '')::uuid) WITH CHECK (tenant_id= NULLIF(current_setting('app.tenant_id',true),'')::uuid);
