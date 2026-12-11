# 微信接入

在 `server/` 下运行命令，使用 Node.js 24。机器人由宿主安装官方 `@tencent-weixin/openclaw-weixin@2.4.3` 和它的依赖。Navi 用插件中的登录、收发和二维码模块。仓库不包含微信登录状态或第三方插件副本。

## 已有 OpenClaw 通道

```sh
node openclaw-weixin/install-weixin-direct-bridge.mjs "$PLUGIN_DIR" "$NEW_BACKUP_DIR" --check
```

这条命令只检查插件版本和入口结构。正式安装时去掉 `--check`。安装器把原来的两个入口保存在新目录，随后写入直连处理。回退时按扩展名将备份还原到 `src/messaging/process-message.ts` 和 `dist/src/messaging/process-message.js`。

更新已有插件时也执行一次安装，再重启 OpenClaw。新版入口会等 Navi 确认收到每条消息，然后继续接收下一条。连发消息因此可以在服务端合并。安装沿用当前微信配对与账号配置。

在宿主进程中设置以下变量。

- `NAVI_DIRECT_AGENT_ID` 填要接入的 OpenClaw 助理 ID。
- `NAVI_DIRECT_BRIDGE_MODULE` 填 `server/next/channels/direct-bridge.mjs` 的绝对文件 URL。
- `NAVI_NEXT_BRIDGE_CONFIG_FILE` 填私有 JSON 的绝对路径。使用下方样例中的 `bridgeOptions` 对象，并在该对象内加上 `"version": 1`。每个接收账号使用单独的 `journalPath`。

## 独立微信通道

复制 [receiver.example.json](receiver.example.json) 到仓库外的私有目录，按实际安装位置修改绝对路径和本机端口。目录权限用 700，配置和凭据文件用 600。让 `protectedOwnerStateDirectory` 指向原有 OpenClaw 的状态根目录。每个新账号单独指定 `stateDirectory`，不能和原目录互相包含。`wechatSecretsFile` 要与 Navi API 使用同一个签名配置。

```sh
node openclaw-weixin/pair.mjs "$RECEIVER_CONFIG"
node openclaw-weixin/activate.mjs "$NAVI_CONFIG" "$HOST_CONFIG" "$STATE_DIR" --check
```

配对程序把短时二维码写入独立目录的 `pairing.png`。让新成员本人扫码。上面的检查会核对现有主账号和数据库中的绑定，要求原微信索引里只有一个主账号。`NAVI_CONFIG` 与 `HOST_CONFIG` 分别指向服务和宿主的私有配置。`STATE_DIR` 必须与 `stateDirectory` 一致。

在已配对的独立目录生成一次性邀请。以下命令遇到已有文件会停止。

```sh
node --input-type=module - "$STATE_DIR" <<'JS'
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const invite = {
  invitationToken: randomBytes(32).toString('base64url'),
  channelSecret: randomBytes(32).toString('hex')
};
await writeFile(join(process.argv[2], 'invite.json'), JSON.stringify(invite), { flag: 'wx', mode: 0o600 });
JS
```

下一步会登记邀请、链接该成员的账号文件并更新签名配置。请串行执行激活，防止多个进程同时写配置。

```sh
node openclaw-weixin/activate.mjs "$NAVI_CONFIG" "$HOST_CONFIG" "$STATE_DIR"
node openclaw-weixin/receive.mjs "$RECEIVER_CONFIG"
```

让配对的成员在自己的微信里发送 `加入 Navi <invitationToken>`。只私下提供该成员的邀请码，保留 `channelSecret` 和账号凭据在服务器上。成员随后用自己的账号授权日历。

运行 `node --test openclaw-weixin/*.check.mjs` 可用合成数据验证收发和插件入口。该命令不会配对、激活或发送消息。
## 微信图片和语音

在直连私有配置的 `media` 中启用下列选项。专用接收器使用 `bridgeOptions.media`。凭据各走自己的私有文件，不写进 JSON，文件权限设为 `600`。

```json
{
  "mediaDirectories": ["/var/lib/openclaw/media/inbound"],
  "vision": {
    "url": "http://127.0.0.1:38001/v1/chat/completions",
    "tokenFile": "/etc/navi/private/vision.token",
    "model": "navi-fast"
  },
  "speech": {
    "url": "https://api.openai.com/v1/audio/transcriptions",
    "tokenFile": "/etc/navi/private/speech.token",
    "model": "gpt-transcribe"
  },
  "silkModule": "/srv/openclaw/extensions/openclaw-weixin/dist/src/media/silk-transcode.js"
}
```

按实际模型网关地址填写 `vision.url`。语音转写可以用自有的 OpenAI 兼容服务。微信已经提供语音转写时直接沿用。标准 PCM WAV 无需本地转换，只有附件是 SILK 时才加载可选的 SDK 解码器。专用接收器从微信 CDN 下载媒体时可以用空的 `mediaDirectories`，主通道填微信插件的实际附件目录。

Navi 把 2 MiB 以内、最长边不超过 4096 像素且总像素不超过 1300 万的 JPG、PNG 发给 GPT。服务器保留原像素，去掉相机信息和图片备注，由模型自动选择识图精度。每个进程一次处理一份附件，最多再等两份，轮到时才读取附件。一张图片最多生成五场草案。你可以在十分钟内回复“都加进去”或“只加第 1 场，第 1 场改到三点半”。Navi 核对后写入生成草案时选定的日历。

如果网关和上游模型确认支持，可以在 `vision.reasoningEffort` 填 `low` 或 `minimal`。Navi 专用网关的 `requestOptions.reasoningEffort.fast` 需要配置成相同的值。旧 OCR 可通过 `localOcrFallback: true` 和 `envFile` 单独启用。
