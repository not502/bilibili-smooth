# B站流畅播放

篡改猴（Tampermonkey）脚本：把 B 站 playurl 下发的 P2P/PCDN 流（`*.mcdn.bilivideo.cn`、`*.szbdyd.com`、`*.edge.mountaintoys.cn` 等第三方 PCDN 边缘）换回响应内自签名的正规 CDN 源，缓解播放缓冲卡顿。零配置，不改画质、编码、弹幕等任何播放设置。

仓库：<https://github.com/not502/bilibili-smooth> · 当前版本 v2.0.4

## 背景

B 站会按调度策略把部分播放流的主地址指向 P2P/PCDN 节点（通常用于分摊 CDN 带宽压力）。本仓库 `test/samples/playurl.json` 这份真实抓取样本中，全部主地址均为 P2P 节点：`*.mcdn.bilivideo.cn` 与第三方 PCDN 边缘域名。这类节点走终端互传/边缘转发，速率随网络波动，不足时播放端表现为频繁缓冲卡顿。

**为什么不伪造签名**：playurl 下发的取流 URL 自带签名参数（`upsig` 等），自己伪造签名换主机实测 403（见 `bilibili-smooth.user.js` 头部设计注释）。因此脚本不伪造签名、不改变 path/query，**只换用响应内 B 站自签名的正规 CDN 备用地址**；对 upos 镜像族，同一路径/签名的 URL 可在同族镜像主机间通用，脚本会用响应内其他 upos 镜像主机补充备线。

**备用清理与 CDN 备线**：B 站播放器在主地址失败/超时/慢速时会按 `baseUrl → backupUrl` 顺序换线；如果备用列表仍残留 PCDN，换源后播放器还是可能轮询回 PCDN 导致卡顿。因此脚本在换源的同时**清除 `backup_url` / `backupUrl` 里的全部 P2P/PCDN 地址并同步两套字段**，只保留正规 CDN 备用；被提升的 CDN 镜像还会用响应内出现过的其他 upos 镜像主机补充最多 4 条 CDN 备线（路径/签名参数保持不变），让播放器的换线只在正规 CDN 之间进行。脚本处理出现任何异常时保持原始响应不变。

**屏蔽 NC/P2P SDK**：B 站播放器在 4K/高码率播放时会动态加载 `nc-loader`（暴露 `window.BPP2PSDK`，创建 `bpNC_<iid>` 对象）并通过 `NCLoader` 调用 `bpNC.getData` 走 P2P/NC 通道取流，即使 playurl 里的 URL 全是正规 CDN，也可能绕开直连 CDN、走邻居节点并参与做种，造成下载速度掉底与卡顿。脚本在 `document-start` 阻止 `BPP2PSDK` 暴露并禁用已存在的 `bpNC*` 对象（`allowDPGetDataByNC`/`allowDPSaveDataByNC` 返回 false），让播放器回退到标准 HTTPLoader 直取 CDN。

## 安装

1. 在 Edge / Chrome 中安装 [Tampermonkey（篡改猴）](https://www.tampermonkey.net/) 扩展；
2. 打开安装直链：<https://raw.githubusercontent.com/not502/bilibili-smooth/HEAD/bilibili-smooth.user.js>（`HEAD` 解析为仓库默认分支，不因默认分支改名而失效）；
3. 在篡改猴弹出的安装页中点击安装。

脚本仅匹配 `https://www.bilibili.com/*`：只在网页版 `www.bilibili.com` 生效；直播 `live.bilibili.com`、移动版 `m.bilibili.com` 及 iframe 内嵌播放器（脚本标注 `@noframes`，不注入 iframe）不在覆盖范围。

## 行为

- **零配置**：无任何设置入口，装上即用（脚本未使用 `GM_*` 存储 API）。
- **不碰播放设置**：不改画质、编码、弹幕等任何选项，只替换取流 URL。
- 每页**首次**换源成功时，右上角短暂提示（约 4 秒）：`B站流畅播放：已将 N 条 P2P/PCDN 流切换为正规 CDN`。
- 控制台输出 `[BiliSmooth]` 前缀日志，可查看每次换源的条数、被换下的节点主机及切换后的目标 CDN 主机；主地址未变但清理了备用 PCDN 时也会输出清理日志。
- **停用**：在篡改猴面板中关闭本脚本即可。

## 工作原理

- 在 `document-start` 注入，同时覆盖三条数据通道：`window.fetch`、`XMLHttpRequest`（`open` 时按 URL 标记、响应就绪后处理）与 `window.__playinfo__`（属性拦截；注入晚于页面内联脚本时就地处理已有值）。三条通道换源成功时都会输出换源日志并触发首次提示。
- 用正则识别 playurl 类接口（`PLAYURL_RE`，见脚本源码）：`/x/`、`/pgc/`、`/pugv/` 命名空间的 `/player/` 路径，其后为 `wbi/`、`web/`、`web/v2/` 之一或直接跟 `playurl`；负向断言排除 `playurlsv` 等以 playurl 开头的其他接口名。
- 按主机与行为特征识别 P2P/PCDN 节点（不依赖 URL 路径一定以 `/upgcxcode/` 开头）：
  1. **已知 PCDN 域名族**：`*.mcdn.bilivideo.(cn|com|net)`、`*.pcdn.bilivideo.(cn|com|net)`、`*p2p.bilivideo.(cn|com|net)`（含 `upos-sz-p2p` / `upos-hz-p2p` 等）、`*.szbdyd.com`、`*.mountaintoys.cn`、`*.nexusedgeio.com`、`*.ahdohpiechei.com`，以及 `upos-*302*`、`upos-sz-mirror14b.bilivideo.com` 等社区确认的 PCDN 节点；
  2. **非默认端口**：80/443 以外的端口（如 `:4483`、`:8082`，PCDN 边缘常用端口）；
  3. **query 带 `os=mcdn`**：用于识别伪装成普通域名的 PCDN（如 `*.edge.mountaintoys.cn`）；
  4. **带 B 站取流路径（`/upgcxcode/`、`/v1/resource/`）的第三方主机**：排除 `*.bilivideo.*` 与 `*.akamaized.net` / `*.akamaihd.net` / `*.akamaiedge.net` 后，其余主机带上述路径即视为 PCDN。
  正常 upos 镜像（`upos-*p2p*` 除外）、`*.akamaized.net` / `*.akamaihd.net` / `*.akamaiedge.net` 以及默认端口（含显式 `:443`）的 bilivideo 主机不会被误判为 PCDN；URL 解析异常时按非 PCDN 安全回退。
- 主地址为 P2P 且备用列表中存在非 P2P 自签名地址时，将其提升为主地址（`base_url`/`baseUrl` 同步），并清除 `backup_url`/`backupUrl` 中的所有 P2P/PCDN 地址（同步为相同内容但独立数组）；主地址原本已是正规 CDN 时也会清理备用里的 PCDN。覆盖 DASH 的 video/audio/dolby/flac 与渐进式 durl。
- 改后主地址若为 upos 镜像主机，会用响应内其他 upos 镜像主机补充最多 4 条 CDN 备线（仅替换 host，保持 path/query 原样），供播放器自身的慢速/超时换线使用。
- 若备用也全是 P2P（无可用 CDN 目标），保持原始响应不变；处理异常时同样保持原响应。

## 测试

```bash
node test/harness/run-tests.js
```

- 29 用例回放测试，需 Node 18+（用到 `structuredClone` 与内置 `Response`/`Headers`）。
- 测试在桩化环境中真实 eval 脚本源码，fetch、XHR、`__playinfo__` 三条通道均有回放用例；真实抓取样本用于 fetch 通道换源冒烟、view 接口透传与 XHR 未就绪透传校验，其余用例使用合成响应。另有回归用例覆盖第三方 PCDN 边缘主机多路径形态判定、备用列表混入 edge 主机不被误提升、正常 CDN 不误判（备用含真正规镜像，误判即会触发改写）、`upos-*p2p*` 主机族识别、备用列表 PCDN 清理与 `backup_url`/`backupUrl` 双字段同步、upos 镜像 CDN 备线补充、XHR 通道换源成功的日志/提示，以及 BPP2PSDK/bpNC 屏蔽。
- 样本已含在 `test/samples/`（`playurl.json`、`view.json`、`provenance.json`），为匿名请求真实 B 站接口的原始响应；来源与抓取方式见 `provenance.json`，抓取脚本为 `test/harness/fetch-samples.mjs`（匿名直取，遇 412 风控自动带浏览器 UA + Referer 重试）。

## 局限

- 若响应内备用地址也全是 P2P 节点，脚本不做任何改写（保持原始响应）——没有可用目标时宁可不换。
- 脚本不测速：首选 CDN 镜像由响应备用顺序决定，upos 备线也只来自响应内出现过的镜像主机。若首选镜像本身很慢，只能依赖 B 站播放器自身的慢速/超时换线在 CDN 备线间切换；若某视频只下发了单一 CDN 主机或该主机全部不可用，仍可能缓冲或加载失败。
- 清除备用列表里的 PCDN 后，脚本不再把原 P2P 地址留作兜底；这是为了阻止播放器在慢速/失败时又切回 PCDN，若所有 CDN 都失败则不会自动回退到 P2P。
- 屏蔽 `BPP2PSDK`/`bpNC*` 会关闭 B 站播放器的 P2P/NC 取流与做种功能；播放器回退到直连 CDN。若 B 站以后改名或改用其他 P2P SDK，需要跟进调整屏蔽名单。
- B 站签名机制若再变化（例如镜像主机不再通用签名或备用地址不再随响应下发），需要跟进适配。

## License

[MIT](LICENSE)，与脚本元数据一致（`bilibili-smooth.user.js` 头部 `@license MIT`）。
