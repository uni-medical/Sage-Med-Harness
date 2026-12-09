<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 安装器引擎模块

`cli/core/installer/engine/index.ts` 是对外统一门面（facade），保留安装器的全部公开导出；除非代码本身属于安装器实现内部，否则新代码应统一从该门面导入。

实现模块严格分层，上层模块只能导入下层模块：

| 层级 | 模块 | 职责 |
| --- | --- | --- |
| 0 | `types.ts` | 共享的安装计划、结果类型、执行上下文与错误类 |
| 1 | `shared.ts` | 网络/代理状态、进度与阶段上报、锁、回执、DSH 路径与通用目录辅助函数 |
| 2 | `python.ts` | Python 元数据、wheel、虚拟环境与依赖兼容性检查 |
| 3 | `github.ts` | GitHub 定位符、源码树、固定提交检出与源码检查 |
| 4 | `mcp.ts` | MCP 探测、配置、环境变量校验与运行期准备 |
| 5 | `cli.ts` | CLI 解析、包准备、启动器生成与激活 |
| 6 | `skill.ts` | Skill 发现、命名与落盘 |
| 7 | `orchestrate.ts` | 安装规划、执行、回滚与卸载编排 |

可变的代理状态与共享缓存统一保存在 `shared.ts` 中，不要复制到其他模块。跨层辅助函数仅用于内部实现协作，不自动视为门面的稳定公开 API。

改动安装器模块后，请运行类型检查（`tsc --noEmit`）、构建（`pnpm run build`）以及 `cli/tests/` 下的安装器契约测试（包括 `test-install-dependency-budget.mjs`、`test-mcp-install-selection.mjs`、`test-user-install-overrides.mjs` 与 `smoke-standalone-package.mjs`）。`package.json` 必须持续随 `dist/` 发布编译产物（含 `dist/core/installer/engine/*.js`）。
