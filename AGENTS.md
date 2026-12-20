# AGENTS.md

Xlear 扩展的开发约定。设计与上手见 `README.md`。

本仓库是 `xlear`（服务端应用）的 **`extension/` 子模块**：通用约定（尽力而为、语言、门槛、提交与分支规则）
以父仓库根目录的 `AGENTS.md` 为准，这里只写扩展特有的规则；两者冲突时以本文档为准。

## 硬性规则
- **不主动操作 X 页面**：所有者的账号与窗口归他本人，需要看 X 上的现象时先问。
  这条只覆盖 X（x.com / twitter.com）；**扩展自己的页面（options / onboarding / popup）属于自查范围** ——
  改完界面或消息链路，应当自己用 CDP 连上去点一遍、量一遍（计算样式、DOM 与实际存储），
  不要停在"编译过了"就交给所有者验。
- 开发期改了扩展代码后，**必须重启浏览器并清掉 `Default/Service Worker` 与 `Default/Code Cache/js`**
  再验：Chrome 会缓存 Service Worker 脚本与页面 chunk，否则量到的是旧构建（本会话被这一点误导过两次）。
- 用 CDP 驱动 Preact 受控输入时，直接赋值 `el.value` 会被覆盖，必须用原生 setter：
  `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v)` 再派发 `input` 事件。

1. 不使用子 Agent 代工，全部任务由本人完成。
2. 不逆向 X 的请求签名；不硬编码 GraphQL `queryId`；不依赖页面 computed font。
3. 只模拟三类点击，全部由用户逐条发起：
   (a) 用户点卡片上的「在 X 上屏蔽」→ 替其点开该帖的更多菜单与「屏蔽」项，之后 X 弹出它自己的
       确认弹窗，由用户点确认；
   (b) 用户点 X 自己的「屏蔽」项后，我们不改写 X 的行为，只把它的确认弹窗藏起来换成理由弹窗；
   (c) 用户在理由弹窗里点「提交」→ 恢复 X 的弹窗并**代其点下 X 的确认按钮**；
       一条可用名单都没有时**完全不介入**，让 X 自己的屏蔽流程照常走完。
   写请求始终由 X 自己发出；扩展不另发任何 X 写请求。
4. 扩展自己不发写请求：屏蔽与静音一律由用户发起、由 X 发出（含 3(c) 的代点确认）；
   扩展对 X 的行为只有「隐藏帖子」这一项。
5. 界面只讲结果：谁被收录、理由是什么；不展示平台内部的处理过程。
6. 不读取、不记录、不哈希 IP；不留安装 ID 或设备标识。
7. **开发在开发分支上做，main 只跟"要发布的版本"走**：功能与修复开一个 `dev-<主题>` 书签
   （`jj bookmark create dev-<主题> -r @`）在其上提交，不往 main 上堆。
   **只有维护者明确要求升版本时**，才把 main 推到要发布的那个提交（`jj bookmark set main -r @`）
   并打 `vX.Y.Z` 标签；**版本号（`package.json` 的 `version`）也只在维护者明确指示时改**。
   维护者明确要求的流程/文档修正可以直接进 main（这类改动不发版）。
   子模块里的提交完成后，父仓库要更新一次子模块指针（见父仓库的"提交"一节）。

## 工具链

Node 22+ 与 pnpm：`pnpm install` · `build` · `build:firefox` · `zip:firefox` · `compile`。
必须用 Node/pnpm：WXT 的 `resolve-config.mjs` 在 Deno 下会报 `Invalid arguments`。

## 扩展注意事项
- 理由弹窗**只列用户已订阅的列表**：订阅集合来自后台（`ListsResponse.subscriptions`），内容脚本不自行判断订阅。举报是「我为什么屏蔽它」，展示未订阅的列表等于让用户替别人做选择。

- 内容脚本渲染原生 DOM，不渲染 Preact 组件（ISOLATED 世界打包后 hooks 上下文会指向另一个实例）；
  `@preact/signals` 的 `signal()` 不依赖 hooks 上下文，可用。
- 内容脚本不经桶文件（会连全部字典一起打包），只按相对路径取叶子模块。
- 内容脚本的语言必须在拿到配置之后再设，否则会出现「列表名俄语、按钮中文」。
- `document_start` 时 `document.head` 可能为 null，注入样式用 `document.head ?? document.documentElement`。
- 模拟点击要派发完整事件序列（pointerdown → mousedown → pointerup → mouseup → click）。
- 运行期状态只能通过 `mutateState` 修改；直接读改写会与并发操作互相覆盖。
- `permissions.request` 必须走在用户手势的同步路径上：先拿到 Promise 再 await，中间不能有别的 await。
- 扩展页面的间距必须显式写：`styles.css` 带 Tailwind preflight，`p`/`h1` 的默认边距已被清零。
- Preact 的 SVG 属性必须用连字符写法（`stroke-width`、`clip-path`），camelCase 会被原样写进 DOM；
  lucide 图标的类名走 `className`。
- 字典里加键要防重名：`mergeDicts()` 遇到重复键直接抛错。四列必须齐全，缺列或空串由父仓库的测试拦下。
- `contract/` 只放扩展真正用到的契约叶子：类型、API 路径、品牌几何、四语言字典。这里是父仓库
  `contract/` 的**裁剪副本**（不带 zod、不带后台与站点的字典），改契约时两边一起改。
- 所有出站**写**请求都必须走 `src/core/api.ts` 的写路径（`write()`）：它按 `src/core/submission.ts`
  的判断，在「在线提交」关闭时直接拒绝。新增会写服务端的功能时不要绕开它，否则开关会失效。
- 配置的形状、默认值与归一化在 `src/core/settings.ts`（纯数据，父仓库的单测直接引用它）；
  `src/core/config.ts` 只管 storage 读写。
- TypeScript 开了 `noUnusedLocals` / `noUnusedParameters`，它翻出的死代码要清掉。
- 改完扩展产物：清掉 profile 的 `Service Worker` 目录再重启浏览器；不要用 `chrome://extensions`
  的「重新加载」（后台会不再注册）。
- 版本号只在 `package.json` 写一次，WXT 取它填清单并用于打包文件名。

## 结构与构建

```
entrypoints/     background、两个内容脚本（x-main / x-isolated）、popup / options / onboarding
src/core/        存储、同步、账号、举报、权限、服务端地址常量
src/x/           选择器、扫描器、过滤引擎、理由弹窗、点击辅助、主题变量
src/ui/          共享组件（列表选择器、标志、图标）与样式
contract/        契约的裁剪副本：类型、API 路径、品牌几何、四语言字典
public/icon/     清单与工具栏图标（PNG）；assets/ 放不参与运行时的标志源文件
docs/screenshots/ README 用的界面截图
```

- `pnpm build` / `build:firefox` / `zip:firefox` / `compile`；产物在 `.output/`。
- 服务端地址只在 `src/core/server.ts` 写一次，清单的 `host_permissions` 由它派生。
- 版本号只在 `package.json` 写一次，WXT 取它填清单并用于打包文件名。
- 算法与数据层的测试在父仓库；本仓库以类型检查与真机构建验证为主。父仓库的
  `tests/i18n_test.ts` 会扫本仓库的 `src/`、`entrypoints/` 与根目录，校验 `t()` 用到的键都存在于字典 ——
  在这里加文案键时，父仓库字典要同步加上。

## 关键设计

- **只隐藏，且不改 X 的渲染流程**：命中过滤库的帖子**不设 `display:none`**、也不替换节点，而是把高度收拢到占位信息那一行，再用不透明的绝对定位遮罩盖住内容（原节点留在 DOM 里）。屏蔽与静音仍只在用户自己点「屏蔽」时发生，写请求由 X 发出。
- **防闪**：`document_start` 把「尚未判定」的帖子设为不可见，判定完打上 `decided` 才恢复；看门狗兜底。
- **节点复用**：X 复用时间线的 `<article>`，判定结果写 `data-xlear-tweet` / `data-xlear-identity`。
- **弹窗**：理由弹窗在 shadow root 内渲染原生 DOM，样式取 `themeVariables()` 注入的 X 主题变量；
  确认后恢复 X 的弹窗并代点其确认按钮（见硬性规则 3c）。
- **页面位置**：弹窗与等待中的菜单只属于发起操作的页面、帖子和原生确认框；导航或原生框消失时取消等待，
  清理锁与 inert，但不恢复旧滚动坐标和旧焦点。相同 URL 的 `replaceState` 只是更新状态，不应取消弹窗。
  等待菜单时的新点击/按键也会取消旧动作，不能代点另一条帖子的菜单。
  滚动锁按 `overflow-x/y` 分别保存值和优先级，只还原自己仍持有的样式；原生流程结束后不额外发送全局 Escape。
  已显示帖文的过滤/展开需要保留首条可见帖文的位置（含部分可见）；新挂载、节点复用、用户滚动及 X/浏览器
  自行恢复位置时不再补偿，不改 `history.scrollRestoration`。回归入口为 `node scripts/verify-scroll.mjs`。
- **存储**：配置与密钥在 `storage.local`；过滤库、覆盖、允许列表与举报队列在 IndexedDB。
  备份导出为 JSON（口令加密，PBKDF2 + AES-GCM），也支持 WebDAV 的 `PUT`/`GET`。
- **界面**：工具栏弹窗宽度不超过视口；注入 X 的弹窗按 VisualViewport 与安全区域定位，列表内部滚动，按钮保持可见。
- **两个名单概念，别混**：服务器列表（`config.subscriptions` 表示勾选，条目在 IndexedDB `filtered`，靠同步拉取）
  与本地列表（`config.localLists`，条目在 `overlay`，只在本机生效，名称与理由交给平台留档）。
  两者的"勾选"含义相同 —— **算不算数**：本地列表的 `enabled` 为假就不再参与匹配、也不出现在屏蔽理由弹窗里，
  但条目原样留着。`ListsResponse.lists` 只放服务器目录，本地列表只在 `local` 里（欢迎页曾把两者混在一起，
  于是本地列表被当成可订阅项）。屏蔽弹窗的名单来源是 `src/x/dialoglists.ts` 这个纯函数：
  已订阅的服务器列表 + 已启用的本地列表。

- **在线提交**：设置页常规选项卡下的开关，默认开启；关掉后**只读不写** —— 举报不进队列
  （队列是"待发"的意思，进了就会在重新打开后补发）、自建列表的名称与理由只落本机。
  设置页的提示、弹窗的状态标记、屏蔽理由弹窗的回执，都要如实说明"只在本机生效"。
- **在线条目接管本地覆盖**：每次同步后 `pruneOverlayCoveredByOnline()` 会把"该账号已经出现在那个
  在线列表里"的覆盖条目摘掉（本地列表的条目永远保留）。规则本身是纯函数
  （`src/core/overlay.ts` 的 `takeOverCoveredOverlay`）；不摘的话，界面会一直把它显示成"待复核"。

## X 平台要点

- 帖子 fiber 已含作者数字 ID、screenName、正文与媒体；不解析 GraphQL，也不包装 `fetch`/`XHR`。
- 时间线会复用 `<article>` 节点，属性原地保留，因此必须写身份标记。
- 不依赖页面 computed font，统一用 X 声明的字体栈；不硬编码 GraphQL `queryId`。

## 发版

`pnpm run pack`（= CI 用的同一条流程）产出 zip / xpi / crx / 源码包与 `SHA256SUMS`；
推 `v*` 标签即由 `.github/workflows/release.yml` 建 Release 并挂产物。完整步骤见 `docs/RELEASING.md`。

- **上架 AMO（listed）**：`main` 上 `package.json` 的版本号一变，`.github/workflows/amo-listed.yml`
  自动打包并 `web-ext sign --channel=listed --approval-timeout=0`（提交完就返回，不等审核）。
  同一个版本在 AMO 只能提交一次，重跑同一次推送会失败 —— 那是预期；也正因为这条限制，
  `release.yml` 里原来的 unlisted 签名（自托管用的 `-signed.xpi`）已注释掉。
  需要那个文件时按 `docs/RELEASING.md` 手动签一次。

- **签名私钥永不入库**（`.gitignore` 有 `*.pem`）：一把钥匙对应一个扩展 ID，换钥匙等于换 ID。
  本地在 `~/.local/share/xlear/crx-key.pem`，CI 在仓库 secret `CRX_KEY`，两边都要离线备份。
- 没有私钥时 `pnpm run pack` 会**直接失败**（不生成临时钥匙）—— 这是故意的。
- 产物名与清单版本都来自 `package.json` 的 `version`；发版前先改它，再打 `vX.Y.Z` 标签。
- **分支**：功能与修复走 `dev-<主题>`，main 只在发版时前进；版本号只在维护者明确指示时改
  （硬性规则 7），改完与标签一起走。

## 依赖版本

`wxt@0.21`、`preact@10.29`、`@preact/signals@2.11`、`@preact/preset-vite@2.10`、
`lucide-preact@1.47`、`idb@8`、`vitest@5.1`；构建需要 Node 22+ 与 pnpm。

## 仓库状态

- 版本 0.7.0，发布标签 `v0.7.0`（Release 附 `-chrome.zip`、`.xpi`、`.crx`、`-sources.zip`、`updates.xml` 与 `SHA256SUMS`）。
  Chrome 与 Firefox 构建通过，`pnpm run compile` 干净，`pnpm run test` 全绿（165 条）。
- 0.7.0 的内容：IDB v2 存储拆分与无损迁移、后台权限网关与 v2 协议、双端 X 适配与三层身份提取、非侵入滚动锁（修复非首屏弹窗滚动重载）、Shadow DOM 紧凑隐藏条与可逆展开/重藏、恢复「仅屏蔽」与去 Tailwind 全界面重设计；上架 AMO 由 `amo-listed` 工作流自动提交。
- crx 自动更新（`updates.xml`）自 v0.4.0 起并入 main；自托管用的 unlisted 签名已注释掉
  （各版本走 listed，两个通道对同一版本号只能提交一次，见「发版」）。
- 隐藏状态以帖子为单位；独占格子额外保留 `data-xlear-cell-hidden` 与卡片高度，保证重建时不会突然撑开。同格有多个作者时不能整格隐藏；新版移动页没有格子，直接在帖子上压缩。**不要用 `display:none`** —— 原节点留在布局中；原始子树设为透明与 inert，避免带 z-index 的头像或媒体穿透遮罩，恢复时保留原有 aria/inert 状态。高度由 ResizeObserver 测量，不播放反复重建的过渡动画。
- 移动 X 可能是无 testid 的 article，React props 只有 Relay fragment 引用；本帖实体在有限 hook 链的 `snapshot.data`。只读当前 fiber，不访问 Relay store 或网络响应。`data-href` / 帖子链接用于排除复用节点的旧身份。

## 状态一致性回归约定

- 配置集合通过 `mutateConfig` 在队列内读改写；不能先用旧数组算补丁再排队。
- 退订只停用，缓存与同步水位一起保留；匹配始终过滤当前启用列表。同步发现条目数与水位不符时重拉，兼容旧版退订留下的空库。
- 导入/导出统一走后台消息。备份完整解析后才合并，事务异常必须显式 abort；成员关系取并集，冲突保留本机配置，队列按目标、帖子、列表去重。导入后清掉版本水位以便重新对齐在线列表。
- 本地证据存为 `overlay.evidence[listId]`，不能再按账号共用最后一条帖子。旧单列表证据可迁移，旧多列表证据不猜归属。
- 在线采纳保留启用选择，采纳先于本轮同步；证据先入队，网络提交失败不阻断名单同步。
- `node scripts/verify-state.mjs` 在独立 profile 中验证六个状态与交互流程；环境变量与其他浏览器验证脚本一致。
