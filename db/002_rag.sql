CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE doc_chunks(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    doc_id uuid NOT NULL,
    chunk_index INT NOT NULL,
    content TEXT NOT NULL,
    embedding vector(384) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (tenant_id, doc_id, chunk_index)
);
CREATE INDEX ON doc_chunks USING hnsw (embedding vector_cosine_ops);

GRANT SELECT, INSERT, DELETE ON TABLE doc_chunks TO app_user;

ALTER TABLE doc_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_chunks FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON doc_chunks USING (tenant_id = NULLIF(current_setting('app.tenant_id',true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id',true),'')::uuid);