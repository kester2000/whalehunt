# 密钥与保密规范

> 适用范围：本仓库的一切提交、分支、issue、PR、文档、截图与 CI 日志。
> 一句话：**仓库里只写「钥匙的名字」，不写钥匙本身。**

## 1. 密钥住在哪里

| 位置 | 用途 | 是否进库 |
|---|---|---|
| `$DSH_HOME/.credentials.yaml`（`refs.GLM_API_KEY` 等） | 运行时凭据，DSH 热加载 | ❌ 绝不 |
| 环境变量（`QQ_APP_ID` / `QQ_APP_SECRET` / `GLM_API_KEY`） | 探针脚本、临时验证 | ❌ 绝不 |
| 仓库里的**引用名**（`credentialRef: GLM_API_KEY`、`apiKeyEnv: GLM_API_KEY`） | 告诉代码去哪找 | ✅ 只有名字 |

## 2. 红线（命中即视为违规）

1. 任何 tracked 文件里出现密钥明文（含 `docs/`、`test/` 夹具、注释、示例）。
2. 提交信息、分支名、标签里带密钥。
3. 把 `.credentials.yaml`、`.env`、`*.pem`、`*.key`、`id_rsa*` 纳入版本库。
4. 在文档里写「示例密钥」时用了真实值（示例要用 `xxxx` / 明显假的串）。
5. 把密钥贴进 issue、PR 描述、CI 日志、截图。

## 3. 误提交了怎么办（按顺序）

1. **先轮换密钥**——只要它进过 git，就当已经泄露；改历史不能补救已经扩散的部分。
2. 再从文件里删掉，换成 ref 名。
3. 最后才讨论改历史（`git filter-repo`），且改完要强推、通知所有克隆者重新拉取。
4. 在 `docs/status.md` 记一笔：时间、哪把 key、怎么泄露、是否轮换。

## 4. 自动闸门

| 闸门 | 位置 | 作用 |
|---|---|---|
| 文件名黑名单 | `.gitignore` | 凭据类文件根本进不了 git |
| 提交前扫描 | `.githooks/pre-commit` | 扫**暂存区**（将要进库的那一份），命中即拒 |
| 推送前扫描 | `.githooks/pre-push` | 再扫一遍跟踪文件 |
| 历史审计 | `node scripts/check-secrets.mjs --all` | 扫全部 git 对象（含已删文件） |
| CI | `.github/workflows/secrets.yml` | 每次 push / PR 在 GitHub 侧再扫一次 |
| 精确比对 | `node scripts/check-key-leak.mjs` | 把真实 key 读进内存逐字节比对（不打印） |

新克隆要先启用钩子（钩子本身在库里，但需要 git 认这个目录）：

```bash
git config core.hooksPath .githooks
```

手动跑：

```bash
node scripts/check-secrets.mjs          # 已跟踪文件
node scripts/check-secrets.mjs --staged # 暂存区
node scripts/check-secrets.mjs --all    # 历史
```

## 5. 为什么扫描器不打印命中的内容

一份会打印密钥的检查脚本，本身就是新的泄露面（终端回滚、CI 日志、截图）。
所以它只报「哪个文件、第几行、命中哪条规则」，值一律不输出。

## 6. 例外

确有需要时，把文件加进 `scripts/check-secrets.mjs` 的 `ALLOWLIST`，并在本文件
第 7 节写下理由与复查时间。**例外本身也要评审**，不能默默加。

## 7. 例外登记

（暂无）
