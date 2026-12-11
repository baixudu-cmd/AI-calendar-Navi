-- 候选仓库显式结构，仅供审阅；应用模块不会自动执行本文件。
CREATE TABLE navi_next_scopes (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  sequence bigint NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE navi_next_records (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  collection text NOT NULL,
  id text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  sequence bigint NOT NULL CHECK (sequence > 0),
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, user_id, collection, id),
  UNIQUE (tenant_id, user_id, sequence),
  FOREIGN KEY (tenant_id, user_id) REFERENCES navi_next_scopes(tenant_id, user_id)
);
CREATE INDEX navi_next_records_incremental ON navi_next_records(tenant_id, user_id, collection, sequence);
