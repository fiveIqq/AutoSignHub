# AutoSign Hub

[![CI](https://github.com/fiveIqq/AutoSignHub/actions/workflows/ci.yml/badge.svg)](https://github.com/fiveIqq/AutoSignHub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Chrome 扩展（MV3），给 AI API 中转站做每日签到。添加站点后，弹窗里每个站点有独立签到按钮，顶部有一键全签，也可以每天定时自动跑。

原生 JS，无构建步骤，无第三方依赖。

## 安装

1. 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选择本目录（含 `manifest.json` 的那一层）

## 添加站点

1. **先在浏览器里登录该中转站**，插件靠你已有的登录态工作，不碰你的账号密码
2. 打开插件设置页（弹窗右上齿轮）
3. 填站点地址，点「授权并检测」
   - 会弹出 Chrome 权限确认，只申请这一个域名
   - 随后自动识别站点类型、用户 ID、账号名和余额
4. 点「测试签到」确认能通，再点「保存站点」

检测不出类型时会回退到「仅页面点击」，仍然可用。知道接口路径的话，展开「高级」手填更可靠。

## 支持的站点类型

签到接口在各个二改分支里已经分叉成四种路径，插件按类型预设区分：

| 类型 | 签到接口 | 说明 |
|---|---|---|
| New API | `POST /api/user/checkin` | QuantumNous/new-api 及多数二改站。签到功能只存在于 v1.0.0-rc 及以后，旧版本会 404 |
| Veloera | `POST /api/user/check_in` | 路径带下划线，奖励字段是 `data.quota` |
| AnyRouter | `POST /api/user/sign_in` | 第三种命名 |
| VoAPI (v2) | `POST /api/check_in` | 顶层路径，响应是 `{code,data,msg}`，Authorization 放裸 JWT |
| 仅页面点击 | — | 不调接口，打开页面找按钮点 |
| 自定义 | 手填 | 自己指定路径、方法、请求体、请求头、选择器 |

**one-api、done-hub、Sub2API 没有签到功能**，接口会 404。这类站点添加后会被识别为「仅页面点击」，如果页面上也没有签到按钮，说明这个站确实不支持签到。

用户 ID 请求头在各分支里名字不同（`New-API-User` / `Veloera-User` / `voapi-user` / `X-Api-User` 等），插件把同一个 ID 同时发到所有已知的头名，所以不必精确判断是哪个版本。

## 签到方式的降级阶梯

「自动」模式按顺序尝试，第一个拿到确定结果就停：

1. **access token** — 用 `Authorization: Bearer <token>`，不开标签页，最快
2. **后台 cookie** — 后台带 cookie 请求。SameSite 策略下可能被丢掉
3. **页内接口** — 把请求注入到站点自己的页面里执行，同源，cookie 一定生效
4. **页面点击** — 打开标签页找按钮点。**这是应对 Cloudflare Turnstile 的唯一办法**

遇到 404 或 Turnstile 会直接跳到第 4 步，因为继续换 HTTP 传输方式不会改变结果。

想固定用某一种，在站点设置里把「签到方式」从「自动」改成具体那一项。

## 自动签到

默认每天 8:00 跑一次，可在设置页改时间。

漏签会自动补：如果关机跨过了定时点，下次启动 Chrome 时会检查今天有没有跑过，没跑就补上。同一天内重复触发不会重复请求，本地记录会短路掉。

## 安全说明

- **权限**：清单里用的是 `optional_host_permissions`，插件默认不持有任何站点的访问权。每加一个站点，才向你申请那一个域名。
- **access token 是明文存储**的（`chrome.storage.local`）。Chrome 扩展没有可用的安全密钥库，任何能读到你 Chrome 配置目录的程序都能拿到。设置页可以关掉「允许保存 access token」，代价是必须保持站点登录态，签到时通常需要短暂打开标签页。
- **页面点击模式**只在你添加的站点域名下注入脚本。按钮匹配优先看文字（「签到」/「check in」），并且要求关键词占标签文字的大部分，避免点到别的控件；禁用状态的按钮不会被点。
- 插件不向任何第三方服务器发送数据，所有请求只发往你自己添加的站点。

## 常见问题

**显示「需要人机验证」** — 站点在签到接口上挂了 Turnstile。插件会把标签页切到前台并留着不关，你手动过一次验证码即可。这种站点无法完全自动化。

**显示「无签到功能」** — 接口返回 404/405，或者站点管理员没开启签到。确认一下该站网页上是否真的有签到按钮。

**显示「需登录」** — 去浏览器里重新登录该站点。如果之前存过 token，可能是 token 失效了，在设置页重新点「生成并保存 token」。

**一直走页内模式，每次都开标签页** — 说明后台请求带不上 cookie。点「生成并保存 token」，之后就能走 token 模式不开标签页了。

## 开发

```bash
node tests/run.mjs             # 160 项测试，覆盖响应归一化、降级阶梯、DOM 点击、探测、并发写入
node tools/validate-manifest.mjs  # 校验 manifest 引用的文件与版本号一致性
node tools/make-icons.cjs      # 重新生成图标
```

测试在 node 下用假的 `chrome` / `fetch` / `document` 驱动真实模块，不需要浏览器。需要 Node 20 及以上。

改动推上来会自动跑 CI（Node 20 / 22）。

## 目录结构

```
manifest.json
icons/                     图标（由 tools/make-icons.cjs 生成）
src/
  background/service-worker.js   定时器、消息路由、并发调度
  core/
    presets.js             各站点类型的接口预设
    signer.js              签到引擎：降级阶梯
    http.js                请求头构造、响应归一化
    tabs.js                标签页生命周期（全局串行）
    detector.js            添加站点时自动探测类型
    storage.js             站点/设置/状态存储
    mutex.js               storage 读改写串行化
    logger.js              签到日志
    format.js              显示格式化
  content/dom-sign.js      注入页面的请求与点击逻辑
  popup/                   弹窗：站点列表、单站签到、一键签到
  options/                 设置页：站点管理、定时设置、日志
tests/                     测试与 chrome/DOM 替身
tools/                     图标生成、manifest 校验
```

## 许可证

[MIT](LICENSE)
