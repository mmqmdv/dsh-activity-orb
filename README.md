# DSH 桌面活动球 / Desktop Activity Orb

DSH在操作浏览器或者其他应用时，应用会覆盖DSH窗口，我们没办法实时获取DSH是正在工作还是已经完成了。面临这个问题，制作了这个可以反馈DSH实时状态的插件。

DSH 桌面活动球是 DeepSeek Harness 的 Windows 桌面插件。一个可拖动、始终置顶的透明角色，会根据最近活跃的会话切换表情。你可以在别的窗口里看到 DSH 是在思考、运行工具、等你回答或授权，还是已经完成。单击角色可切回 DSH，拖动后会记住位置。状态数据保存在本机，默认快照只记录表情和运行信息。

A draggable Windows desktop character that shows the status of the most recently active DeepSeek Harness session. Click it to bring DSH to the front. Activity snapshots stay on your computer.

| 思考中 / Thinking | 运行中 / Running | 已完成 / Done |
| :---: | :---: | :---: |
| ![托腮思考的角色](native/images/think.png) | ![操作电脑的角色](native/images/running.png) | ![举手庆祝的角色](native/images/done.png) |

| 等待 / Waiting | 出错 / Error | 空闲 / Idle | 离线 / Offline |
| :---: | :---: | :---: | :---: |
| ![等待回答或授权的角色](native/images/wait.png) | ![带警告提示的角色](native/images/error.png) | ![捧杯休息的角色](native/images/idle.png) | ![带断线提示的角色](native/images/offline.png) |

## 运行环境

- Windows 10 或 11，需要 Windows PowerShell 5.1 和 WPF。
- DeepSeek Harness Desktop 0.4.x（按 0.4.0-rc.1 适配）；旧版 DSH 请继续使用 1.0.1。
- 七张 PNG 随包分发。Python、Pillow 和 NumPy 仅用于从原图重新生成素材。

## 安装

1. 打开 DeepSeek Harness Desktop，在侧栏选择 **插件 → 添加插件**。
2. 将下面的仓库地址粘贴到安装框；本地开发时也可在“添加插件”中选择项目目录。完成安装并启用。若桌面端提示重启，请重开 DSH。

   ```text
   https://github.com/mmqmdv/dsh-activity-orb
   ```

3. 开始一段会话，桌面角色会随活动状态换图。也可从 [GitHub Releases](https://github.com/mmqmdv/dsh-activity-orb/releases) 下载版本化的 `.tgz` 包。

[DeepSeek Harness 官方插件管理说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.zh.md#安装一个组合包)

## 状态与图片

| 状态 | 显示 | 含义 |
| --- | --- | --- |
| 思考中 | `think`（托腮、问号气泡） | 模型正在推理或生成 |
| 运行命令 | `running`（敲键盘、代码气泡） | 正在执行工具 |
| 等你回答 | `wait`（竖手指、选项列表气泡） | `ask_user_question` 在等你 |
| 等你授权 | `wait`（同上） | 审批请求在等你 |
| 本轮完成 | `done`（举手、对勾气泡） | 一轮结束 |
| 出错 | `error`（冒汗、警告三角气泡） | 轮次以失败结束 |
| 空闲 | `idle`（捧杯喝茶、无气泡） | 没有在跑的轮次 |
| 离线 | `offline`（摊手、断网气泡） | 宿主仍运行，状态文件持续无法读取 |

回退链：**目标图 → `running` → 蓝色渐变圆**。任何一张图缺失、损坏或读不出来，都只会退化到下一级，不会空白也不会崩。

七张 256×256 PNG 随插件安装，放在 `native/images/`。从源码目录可用 `python tools/make-art.py <原图目录>` 重新生成，需要 Pillow 和 NumPy。脚本按 `SRC` 中的文件名读取原图，裁去空白、补成正方形，再缩放并保留原图的透明度。

## 操作

| 操作 | 效果 |
| --- | --- |
| 单击角色 | 把 DSH 窗口拉到最前（最小化则还原） |
| 拖动角色 | 移动位置，松手后记住（存的是角色右下角，改尺寸也不会漂） |
| 右键角色 | 打开 DSH / 重置位置 / 退出；菜单文案跟随 `lang` |

角色窗口大小为 200 × 200，使用透明背景。

## 延迟

1.0.0 从「会话状态变化」到「角色换图」的端到端延迟中位约 53 ms，样本最大约 89 ms（Windows、PowerShell 5.1 + WPF，2026-11-27，各 12 次样本）。1.1.0 调整了状态机与启动回放，尚未重新测量延迟。

| 环节 | 改前 | 改后 |
| --- | --- | --- |
| 宿主侧（事件 → 写 `state.json`） | 中位 54 ms／最大 198 ms（180 ms 防抖） | 中位 7 ms／最大 10 ms（状态变化立即写，其余 60 ms 合并） |
| 球侧（写盘 → 应用） | 中位 156 ms／最大 263 ms（250 ms 轮询） | 中位 46 ms／最大 79 ms（60 ms 轮询 + 先比文件时间戳再解析） |

单独调试 `native/orb.ps1` 时可以附加 `-DiagPath <日志>`。每次按有效快照换图后，日志会记录快照时间、应用时间和图片名称。两个时间的差值就是球侧延迟。

## 实现

1. **宿主插件**（`index.js` + `src/state.js`）跟踪最近活跃的顶层会话，并根据尚未完成的操作决定图片。优先显示等待授权，其次是等待回答、执行工具和思考。插件启动时会回放已有顶层会话日志以恢复正在进行的轮次，不跟随 `subagent` 子会话。图片变化时立即原子写入快照，写入失败会重试。开启详情后，同一张图片下的活动更新会合并写入，内容相同的快照会跳过。
2. **桌面伴侣**（`native/orb.ps1`，PowerShell 5.1 + WPF）每 60 ms 检查快照修改时间。短暂读取失败时继续显示上一张图并重试，持续失败约 1.5 秒后切换为离线图。窗口位置按整个虚拟桌面校验，可保留副屏位置；右键“重置位置”可移回主屏。宿主退出或插件卸载时，伴侣退出。

默认数据目录为 `%LOCALAPPDATA%\dsh-activity-orb\`。每个插件实例使用自己的运行子目录，位置记忆和错误日志保存在父目录。

| 文件 | 内容 |
| --- | --- |
| `run-<运行标识>/state.json` | 当前快照，默认只记录图片、版本、写入时间和运行标识 |
| `run-<运行标识>/runner.json` | 宿主 PID 与运行标识 |
| `window.json` | 角色位置（右下角坐标） |
| `orb.log` | 伴侣进程的 stderr，排障用 |

## 已知限制

- 活动详情可在 DSH 窗口查看。开启 `activityDetails` 后，本地快照还会保存标题、计时和活动摘要，摘要可能含有提问、回复、推理或命令参数。此开关仅控制快照内容。
- 浮球跟随最近活跃的顶层会话。纯浏览器环境无法显示本机桌面浮球。
- 浮球只跟随顶层用户会话，不跟随 `subagent` 子会话；每个 DSH 实例会启动自己的浮球。
- 独占全屏的应用可能盖住浮球。

## 开发与验证

- 宿主代码是纯 ESM，无运行时依赖、无需编译；`src/state.js` 是与 Cordis、文件系统和桌面窗口无关的纯状态机。
- 需要 Node.js 24.22.3+（或 DSH 内置的同等 Node 运行时），运行 `npm test` 或 `node --test`。测试覆盖审批配对、独立压缩、子代理标签、回合结束映射、启动回放与退出清理。
- `native/orb.ps1` 必须保持纯 ASCII；修改后使用 Windows PowerShell 5.1 解析器检查语法。

## 配置

可在用户自己的补丁层配置 `activity-orb` 条目。

```yaml
- insert:
    - id: activity-orb
      name: dsh-activity-orb
      config:
        activityDetails: false  # 可选，设为 true 可保存本地活动摘要
        lang: zh               # 详情文案语言，可设为 en
        stateDir: 'D:\somewhere\orb'  # 可选，覆盖默认数据目录
```
