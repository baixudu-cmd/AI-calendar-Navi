// 在有截止时间的工作线程中调用配置好的微信 SDK SILK 解码器。
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

const { silkToWav } = await import(pathToFileURL(workerData.modulePath).href);
const wav = await silkToWav(Buffer.from(workerData.buffer));
parentPort.postMessage(wav?.length <= 4 * 1024 * 1024 ? wav : null);
