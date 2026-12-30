# magpie-plugins

eya46 的 Magpie 插件集合，使用 pnpm workspace 管理，各插件位于 `packages/` 下。非官方项目，与 Magpie、TRAE 或字节跳动无隶属关系。

| 包 | 功能 |
| --- | --- |
| [@eya46/magpie-traecli-usage](packages/traecli-usage/README.md) | 将 TRAE CLI 调用同步到 Magpie 用量页，按模型、日期、项目和会话查看明细，查询 CLI 实扣积分和 TRAE CN 桌面端逐轮账单 |

## 安装

在 Magpie「插件 → 发现」中找到插件，或执行：

```sh
magpie plugin add @eya46/magpie-traecli-usage
```

安装后打开「插件 → TRAE CLI 统计」，或在「用量 → 请求」筛选 Agent `traecli`。统计口径、权限与数据范围见[插件使用说明](packages/traecli-usage/README.md)。

## 本地源码安装与开发

插件直接运行源码，无需构建或安装运行时依赖。在本仓库根目录执行：

```sh
magpie plugin add ./packages/traecli-usage
```

本地安装会在 Magpie 中保留对该目录的引用，移动或删除目录前请先停用或卸载插件。安装后会默认补录已有的 TRAE CLI 历史用量，详见插件说明。

开发建议使用 Node.js 24，pnpm 版本见根目录 `package.json`：

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm --filter @eya46/magpie-traecli-usage pack --pack-destination dist
```

在隔离的 Linux 测试环境中设置 `MAGPIE_BINARY` 和 `MAGPIE_BUN` 为可执行文件绝对路径，再运行 `pnpm test:host`。该测试启动真实 Magpie，使用临时 HOME、独立端口和合成会话，积分查询由模拟 CLI 处理，不需要真实登录。

## 发布子包

修改对应子包的 `version` 后执行（子包已配置公开发布权限）：

```sh
pnpm --filter @eya46/magpie-traecli-usage exec npm publish
```

发布前同步插件说明（中文界面直接读取本地 `README.zh-CN.md`；用 `npm publish` 而非 `pnpm publish` 可把 `readme` 写进 npm 元数据，作为其他语言的兜底）：

```sh
Copy-Item packages/traecli-usage/README.md packages/traecli-usage/README.zh-CN.md
```
