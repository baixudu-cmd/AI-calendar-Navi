// 独立服务在创建目录前后都检查目标，防止符号链接把工作区导向已有日历。
import path from 'node:path';

// 兼容原服务的默认安装目录，允许管理员额外保护自定义数据目录。
export function isProtectedDirectory(value) {
  const configured = process.env.NAVI_PROTECTED_DATA_DIRECTORY;
  if (configured && !path.isAbsolute(configured)) throw Error('受保护目录需要使用绝对路径');
  const roots = ['/opt/navi-calendar'];
  if (configured) roots.push(path.resolve(configured));
  return roots.some(root => {
    const suffix = path.relative(root, value);
    return suffix !== '..' && !suffix.startsWith('..' + path.sep) && !path.isAbsolute(suffix);
  });
}
