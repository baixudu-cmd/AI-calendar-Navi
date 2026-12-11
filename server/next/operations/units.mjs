// 运维服务模板只生成待审阅文本，管理员安装后才安排本地备份与只读健康检查。
import { absolute, OperationError } from './contracts.mjs';

// systemd参数只接受宿主常规绝对路径，拒绝变量展开和控制字符。
function argument(value) { absolute(value); if (!/^[A-Za-z0-9_./-]+$/.test(value)) throw new OperationError('INVALID_UNIT_PATH'); return value; }
// 不重复创建定时任务；宿主先核对现有同名单元，再安装返回的四份文件。
export function operationsUnits({ nodePath, cliPath, planFile } = {}) {
  const command = argument(nodePath) + ' ' + argument(cliPath), plan = argument(planFile);
  return {
    'navi-private-backup.service': `[Unit]\nDescription=Navi private consistent backup\nAfter=network-online.target\n[Service]\nType=oneshot\nUMask=0077\nExecStartPre=${command} resume-after-backup ${plan}\nExecStart=${command} backup ${plan}\nExecStopPost=${command} resume-after-backup ${plan}\nNice=10\nIOSchedulingClass=idle\nKillMode=mixed\nTimeoutStartSec=15min\nTimeoutStopSec=15min\n`,
    'navi-private-backup.timer': '[Unit]\nDescription=Navi daily private backup\n[Timer]\nOnCalendar=*-*-* 03:15:00 Asia/Shanghai\nRandomizedDelaySec=5min\nPersistent=true\nUnit=navi-private-backup.service\n[Install]\nWantedBy=timers.target\n',
    'navi-private-health.service': `[Unit]\nDescription=Navi read-only health check\nAfter=network-online.target\n[Service]\nType=oneshot\nUMask=0077\nExecStart=${command} health ${plan}\nTimeoutStartSec=2min\n`,
    'navi-private-health.timer': '[Unit]\nDescription=Navi periodic health check\n[Timer]\nOnBootSec=2min\nOnUnitInactiveSec=5min\nRandomizedDelaySec=20s\nUnit=navi-private-health.service\n[Install]\nWantedBy=timers.target\n',
  };
}
