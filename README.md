# Comment Translate Edge

给 [Comment Translate](https://github.com/intellism/vscode-comment-translate) 使用的免费 Edge 翻译源。

- **无需 API Key**、无需账号、无需下载模型。
- 自动检测源语言，支持中文简繁区分（`zh-Hans` / `zh-Hant`）。
- 支持 Comment Translate 的悬停、沉浸式、选区等全部翻译场景。
- 默认在非信任工作区（Restricted Mode）中禁用，避免代码文本未经授权外发。

## 使用

要求 VS Code **1.92+**（桌面版）并联网；安装本扩展时会自动安装依赖扩展 [Comment Translate](https://marketplace.visualstudio.com/items?itemName=intellsmi.comment-translate)。

1. 打开命令面板，执行 **Change translation source**。
2. 选择 **Edge Translate**。
3. 将鼠标悬停在注释或字符串上即可翻译。

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `edgeTranslate.timeoutSeconds` | `15` | 单次翻译请求超时时间（秒）。 |
| `edgeTranslate.allowInUntrustedWorkspaces` | `false` | 是否允许在非信任工作区中发送翻译请求（需在用户设置中开启）。 |

## 注意事项

- 本扩展调用 Edge 内部非公开接口，可能随时限流、变更或失效，无 SLA 保障。
- 待翻译文本会发送至微软服务器，请勿用于机密内容。
- 在 Remote SSH / WSL / Dev Container 场景下，翻译请求由本地客户端进程发起（网络与代理配置以本机为准）。
- 可在输出面板的 **Edge Translate** 通道查看耗时、重试与错误日志（不记录原文）。
