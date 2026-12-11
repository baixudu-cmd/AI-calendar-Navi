// 仓库统一入口；真实数据库由部署阶段显式配置，本模块不创建连接或迁移数据。
export { createMemoryRepository } from './memory.mjs';
export { RepositoryError, RevisionConflictError } from './shared.mjs';
export { createFileRepository } from './file.mjs';
export { createPostgresRepository } from './postgres.mjs';
