// PostgreSQL仓库只接受宿主注入的pool；不创建连接配置、不执行schema或迁移。
import { normalizeScope, assertName, cloneData, listOptions, expectedRevision, nextNumber, RevisionConflictError, RepositoryError } from './shared.mjs';
// 数据库bigint必须仍落在JavaScript安全整数范围。
function counter(value) { const number = Number(value); if (!Number.isSafeInteger(number) || number < 1) throw new RepositoryError('INVALID_DATABASE_RECORD', '数据库版本或序号无效。'); return number; }
// 仅返回公开业务行，不把SQL或数据库扩展字段交给业务模型。
function rowOf(row) { return row ? { id: row.id, revision: counter(row.revision), sequence: counter(row.sequence), data: cloneData(row.data) } : undefined; }
// 所有范围与对象定位都使用参数化查询，表名由本模块固定。
function reader(query, scope, assertOpen = () => {}) {
  const key = [scope.tenantId, scope.userId];
  return {
    async get(collection,id) { assertOpen(); assertName(collection,'collection'); assertName(id); const result = await query('SELECT id,revision,sequence,data FROM navi_next_records WHERE tenant_id=$1 AND user_id=$2 AND collection=$3 AND id=$4', [...key,collection,id]); return rowOf(result.rows[0]); },
    async list(collection,options) { assertOpen(); assertName(collection,'collection'); const {afterSequence,limit}=listOptions(options); const result=await query('SELECT id,revision,sequence,data FROM navi_next_records WHERE tenant_id=$1 AND user_id=$2 AND collection=$3 AND sequence>$4 ORDER BY sequence ASC LIMIT $5',[...key,collection,afterSequence,limit]); return result.rows.map(rowOf); },
  };
}
// 数据库初始化由单独批准的部署操作负责，创建实例本身不发起查询。
export function createPostgresRepository({pool} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new RepositoryError('INVALID_POOL', '需要宿主提供数据库连接池。');
  const withClient = async callback => { const client=await pool.connect(); try { return await callback(client); } finally { client.release(); } };
  return {
    async read(scope,collection,id) { scope=normalizeScope(scope); return withClient(client=>reader(client.query.bind(client),scope).get(collection,id)); },
    async list(scope,collection,options) { scope=normalizeScope(scope); return withClient(client=>reader(client.query.bind(client),scope).list(collection,options)); },
    async transaction(scope,callback,{readOnly=false}={}) {
      scope=normalizeScope(scope); return withClient(async client=>{
        let open=true; const assertOpen=()=>{if(!open)throw new RepositoryError('TRANSACTION_CLOSED','事务已经结束。');};
        await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
        try {
          const reads=reader(client.query.bind(client),scope,assertOpen);
          // 微信核对绑定、用户和成员资格时读取同一快照，避免每次轮询都占用管理行的写锁。
          if (readOnly) {
            const result=await callback(reads);
            open=false;
            await client.query('COMMIT');
            return result;
          }
          const key=[scope.tenantId,scope.userId];
          await client.query('INSERT INTO navi_next_scopes(tenant_id,user_id,sequence) VALUES($1,$2,0) ON CONFLICT(tenant_id,user_id) DO NOTHING',key);
          await client.query('SELECT sequence FROM navi_next_scopes WHERE tenant_id=$1 AND user_id=$2 FOR UPDATE',key);
          const tx={...reads,async put(collection,id,data,options){
            assertOpen(); assertName(collection,'collection'); assertName(id); data=cloneData(data); const current=await reads.get(collection,id),expected=expectedRevision(options),actual=current?.revision||0;
            if(expected!==actual)throw new RevisionConflictError(expected,actual);
            const sequenceResult=await client.query('UPDATE navi_next_scopes SET sequence=sequence+1 WHERE tenant_id=$1 AND user_id=$2 RETURNING sequence',key),sequence=counter(sequenceResult.rows[0]?.sequence),revision=nextNumber(actual);
            const result=await client.query('INSERT INTO navi_next_records(tenant_id,user_id,collection,id,revision,sequence,data) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT(tenant_id,user_id,collection,id) DO UPDATE SET revision=EXCLUDED.revision,sequence=EXCLUDED.sequence,data=EXCLUDED.data RETURNING id,revision,sequence,data',[...key,collection,id,revision,sequence,JSON.stringify(data)]);
            return rowOf(result.rows[0]);
          }};
          const result=await callback(tx);open=false;await client.query('COMMIT');return result;
        } catch(error) { open=false;try {await client.query('ROLLBACK');}catch{throw new RepositoryError('ROLLBACK_FAILED','数据库事务结果需要管理员核对。');}throw error; }
      });
    },
  };
}
