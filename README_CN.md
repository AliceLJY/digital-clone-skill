<div align="center">

# Digital Clone

**语料驱动的数字分身 Claude Code Skill**

*采集你的 AI 对话，提取你的人格特质，部署一个说话像你的分身。*

一个 Claude Code Skill，把对话历史和写作转化为数字分身——引导你完成语料采集、清洗、人格提取、System Prompt 生成和验证全流程。附带可选的 Bun CLI/MCP 工具做机械性数据预处理。

[![MIT License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude_Code-Skill-blueviolet)](https://claude.com/claude-code)

[English](README.md) | **简体中文**

</div>

> **状态：** 仅维护 · 2026-10 最后核验。代码稳定、CI 为绿，但作者自 2026 年 6 月起已不在日常使用；没人走的路径上的已知问题不主动修。它的现役后代是 [etwin-bot](https://github.com/AliceLJY/etwin-bot)。

---

## 它能做什么

**适合谁：** 手里有大量自己写的文字和 AI 对话、想要一个*写作风格校准器*——一份按自己的方式回答问题的 System Prompt——而不是又一个通用助手的人。作者本人就是这样用的，第一个克隆对象就是她自己。目前外部使用者很少。来龙去脉见 [docs/story.md](docs/story.md)。

Skill 引导你走完 6 阶段流程，全程对话式——不需要任何运行时依赖：

| 阶段 | 名称 | 做什么 |
|------|------|--------|
| 1 | 目标画像 | 确定克隆目标，盘点数据源 |
| 2 | 语料搜集 | 采集已做隐私脱敏的语料（对话记录、文章、调研） |
| 3 | 语料清洗 | 清洗、去重、二次脱敏、语料就绪度评估 |
| 4 | 灵魂锻造 | 提取人格，生成 System Prompt |
| 5 | 验证测试 | 陷阱问题测试，附通过标准（目标：≥80%） |
| 6 | 部署上线 | 平台部署指南（NotebookLM / bot / 通用 LLM） |

### 两种模式

- **Self Mode** —— 从本地 AI 对话和写作克隆自己
- **Mentor Mode** —— 通过 6 角度并行调研克隆名人（本人原声、即兴反应、外部评价、决策记录、社交碎片、时间线）

---

## 快速开始

安装 Skill（这就是全部安装步骤）：

```bash
mkdir -p ~/.claude/skills/digital-clone
curl -o ~/.claude/skills/digital-clone/SKILL.md \
  https://raw.githubusercontent.com/AliceLJY/digital-clone-skill/main/SKILL.md
```

然后在 Claude Code 里说：

> 帮我克隆自己，用我的公众号文章和 CC 对话记录
> 帮我克隆纳瓦尔做数字导师

Skill 会逐阶段对话式推进，每一步都等你确认。所有产出落在当前目录的 `./clone-workspace/`。

---

## 可选：CLI 预处理工具

> **需要 [Bun](https://bun.sh)。** CLI 无法在 Node.js 下运行（依赖 Bun 的 TypeScript 模块解析）。不用 Bun 的话可以完全跳过本节——Skill 自身覆盖完整流程。

语料量很大时（数千个 transcript 文件），CLI 做机械性工作比对话内处理更快：

```bash
git clone https://github.com/AliceLJY/digital-clone-skill.git
cd digital-clone-skill
bun install   # 也可以 npm ci（CI 用仓库里的 package-lock.json）；CLI 本身仍须在 Bun 下运行

bun run src/cli.ts init --target "你的名字" --mode self
bun run src/cli.ts ingest --source all
bun run src/cli.ts refine
bun run src/cli.ts readiness
```

![在四篇虚构样例文章上跑一遍 CLI：邮箱在第一次写盘前就被替换；四篇短文远远不够，所以就绪度评估给出 INSUFFICIENT。](docs/assets/cli-sample-run.png)

**重要：** workspace 路径相对于运行命令的目录。如果用 CLI 预处理，请在同一目录启动 Claude Code 会话，Skill 才能找到 `./clone-workspace/`。清洗后的语料会区分 `*-user.md`（你的原声——用于人格提取）和 `*-assistant.md`（AI 回复——仅作参考，不进灵魂锻造）。

**隐私边界：** ingest/import 会先在内存中对常见敏感值做尽力脱敏，再首次写入 `raw/*.jsonl`；不会先写一份未过滤副本、再覆盖它。`raw/` 仍包含私人对话正文，规则也不可能识别所有凭证和个人信息，分享或上传前必须人工检查。加 `--no-raw` 可只扫描和报告，完全不生成 raw 语料文件。refine 仍会对旧文件或手动放入的文件再做一次脱敏，原始源文件不会被修改。

脱敏规则能认什么（基于规则，见 `src/sanitize.ts`）：

- **能认：** 私钥块；URL 里的账号密码；JWT；AWS、Google、GitHub、GitLab、Hugging Face、Slack 和机器人令牌；`sk-`/`pk-` 密钥（被换行截成两段也能认）和 Stripe 式 `sk_live_`/`sk_test_`、`rk_live_`/`rk_test_`、`whsec_`（大小写都认）；`Authorization: Bearer …` 和 `Authorization: Basic …`（也认 url-safe base64 和 `headers.set('Authorization', 'Basic …')`）；`password`/`token`/`secret`/`api key`（也认 `apikey`、`api_key`、`api-key`）后面跟 `=`、`:` 或 `is` 的值，包括带空格的引号值；`pass:`/`passcode:` 后面带数字的值；只隔一个空格的 `password 值`（值 8 个字符以上，大写、小写、数字都有）；`api key 值` 或 `api key 是 值`（值 8 个字符以上且带数字，或 16 个以上大写字母；但小写单词加 1–4 位数字结尾的如 `rotation2024`、`v2…` 开头的、纯数字的不算）；JSON/字典写法里以敏感词结尾的键，比如 `"password": "…"`、`'api_key': '…'`、`"Authorization": "Basic …"`（只替换值，键留着；值里可以有转义或另一种引号）；`密码`/`密碼`/`口令` 后面跟 `：`、`是`、`就是`、`为`/`為`、`改成了`/`改为`/`设为`/`换成` 或只隔一个空格的具体值（4 个以上非汉字字符，不是 `密码为8-16位` 这种长度规则，也不是链接；只隔空格时要 6 个字符以上且带数字，不能是日期或算法名（`SHA256`、`bcrypt12`），后面也不能紧跟 `报错`、`改过` 这类动词），或紧贴在 `密码` 后面、8 个字符以上且有字母有数字的值；邮箱，包括全角 `＠`、URL 里的 `%40` 和 `name [at] example.test`；大陆手机号：连写（写在一行里在哪都认；中间有一个换行时不能在一列数字里）、用短横、全角短横、点、长横、间隔号或下划线分成 3-4-4、用一到两个空格分成 3-4-4（前面不远处要有 `+86`/`0086` 或电话类词，如 `电话`、`手机`、`号码`、`tel`、`call`，且前后不紧挨别的数字）、没有电话类词但用单个空格分成 3-4-4 且第一组是在用的大陆手机号段、后两组既不都是 50 的倍数、也不都是常见分辨率数值（`138 0013 8000` 会打；`139 2000 3000`、`分辨率 192 1080 1920`、`138 1024 2048` 不打）、带 `+86`/`0086`/裸 `86` 前缀、全角数字；带短横区号的大陆座机（`020-12345678`）；带分隔符的北美号（`415-555-0123`、`(415) 555-0123`），或紧跟在电话类词后面的 10 位数字；出生日期真实存在（1900–2099）且校验位成立的 18 位身份证号（也认 6-8-4 分组、全角数字、后面紧跟字母）；通过 Luhn 校验的 16–19 位银行卡号（连写，紧挨别的数字也认；或四位一组，用空格、短横、两三个空格或点分隔；前后紧挨金额或有效期也能认；一串四位数里只认贴着两头或紧挨另一张卡的那一段，所以分组卡号两边都紧挨四位数时不认，比如 `5000 4242 4242 4242 4242 2028`）；从路名到门牌号的中文地址，前面有省市区县的一起打（`北京市朝阳区建国路88号院3号楼2单元501室`、`中山路10号`、`某某路12弄3号`、`某某路二段8号`、`某某路88号某某花园3栋2单元501室`、`某某南一道8号`、`某某大街甲6号`、`某某路八十八号`、`某某大道中99号`、`某某路103号某某广场A座1201`、繁体如 `某某區某某路103號`、`号` 前有空格）；街道名和后缀首字母大写的英文地址（`123 Main Street`、`350 5th Ave`，也认 Parkway、Circle、Square、Crescent、Close、Gardens），街道名首字母大写、后缀小写的强后缀（`123 Main street`），或全小写、带强后缀的英文地址（`123 main street`、`42 oak ln`）。强后缀（Street、Road、Avenue、Lane、Boulevard、Parkway 及其缩写）前面的门牌号，不管前面是介词还是冠词都认（`moved from 12 Oak Road`、`ship to 2020 Main Street` 会打）；只有前面是计数类的词（`top 10`、`version 2`、`chapter 3`、`bought 2`）、时间介词后面的年份（`in 2024 main street`）、或数字后面紧跟单位词（`2 hour road trip`、`24 hour street parking`）时不算地址。弱后缀（Drive、Court、Way、Place 等）前面如果是 `in`、`on`、`from`、`the`、`for`、`of`、`have` 这类词就不算地址（`I have 2 Google Drive accounts`）。
- **不认（举例）：** 15 位旧身份证号；校验位或出生日期不成立的 18 位数字、过不了 Luhn 的 16–19 位数字（有意不打码，免得误伤订单号）；没有门牌号（`朝阳区建国路`）或没有路名（`幸福小区5栋302`、`某某镇某某村12号`）的中文地址；没有街道后缀的英文地址（`PO Box 12`、`1 Infinite Loop`），全小写但后缀不在 street/st/avenue/ave/boulevard/blvd/road/rd/lane/ln 里的，数字后有逗号的（`123, Main Street`），后缀前换行的，后缀紧贴中文的（`88 中山Road`）；用空格分成 3-4-4、前面既没有 `+86` 也没有电话类词、且第一组不是在用号段、或后两组都是 50 的倍数或都是常见分辨率数值的手机号（`139 2000 3000` 和三个并排的数分不开；真号码因此大约一万个里漏四个）；只隔一个空格、形如小写单词加 1–4 位数字的 `api key` 值（用 `=` 或 `:` 仍然认）；弱后缀（Drive、Court、Way、Place 等）的英文地址紧跟在 `in`、`on`、`from`、`the`、`for`、`of` 这类词后面的（`parcel for 40 Demo Court`）；两边都紧挨四位数的分组卡号；路名是普通名词的「地址」（`高速公路3号出口`、`思路3号方案` 有意不打码）；前面没有电话类词的裸 10 位数字（`created_at 1733650000` 有意不打码）；不带上述关键词的密码和密钥；姓名、生日以及上面没列出的其他信息。

已知副作用：随机的 16–19 位数字大约十个里有一个碰巧过 Luhn，所以较长的订单号、快递单号偶尔会被换成 `[CARD_REDACTED]`；随机三个并排、长得像 3-4-4 的数（`150 2333 4567`）大约 6% 会被当成手机号；一串四位数或年份两头仍可能被截出一段当卡号；`2 Supreme Court rulings`、`Windows 11 Pro Drive` 这类首字母大写的短语可能被当成英文地址；带 `call`、`手机`、`电话` 的词后面的裸 10 位数字（`tool call id 1234567890`）会被当成电话；中文路名最多往前取十个字，路名前面没有虚词时（比如 `老店北京市…`）会连带打掉。规则写成在超长或恶意构造的输入上也不会变慢（每条都用 40 万字的构造测过），但这是测试验证的，不是证明。

规则只覆盖这些格式，**`raw/` 和 `refined/` 分享或上传前必须人工检查。**

| 命令 | 说明 |
|------|------|
| `bun run src/cli.ts init` | 初始化工作区和配置 |
| `bun run src/cli.ts ingest --source <src> [--no-raw]` | 扫描语料，写入前脱敏，也可完全不写 raw 文件 |
| `bun run src/cli.ts import <path> [--no-raw]` | 按同样的隐私规则导入外部文件（Mentor Mode） |
| `bun run src/cli.ts refine` | 清洗、去重、脱敏 |
| `bun run src/cli.ts readiness` | 生成语料就绪度报告 |
| `bun run src/cli.ts stats` | 显示语料统计 |
| `bun run src/cli.ts verify-template` | 生成测试用例模板 |
| `bun run src/cli.ts deploy-guide --platform <p>` | 生成部署指南 |
| `bun run src/cli.ts refresh` | 重扫数据源，把新内容合并进清洗后的语料 |


### 支持的语料来源

`ingest --source <src>` 内置以下解析器：

| 来源 | 读取 | 说明 |
|------|------|------|
| `cc` | Claude Code 对话记录（`~/.claude/projects`） | 自动探测 |
| `codex` | Codex CLI 会话（`~/.codex/sessions`） | |
| `gemini` | Gemini CLI 历史文件（`~/.gemini/tmp`） | 只能读旧历史——Google 已于 2026-06-18 停止个人账号的 Gemini CLI |
| `memory` | Claude Code 记忆文件（`~/.claude/projects/*/memory`） | 自动探测 |
| `articles` | 你自己写的 `.md` / `.txt` / `.html` 文章目录 | 默认关闭，需在 `config.json`（`init` 生成）或 `~/.config/digital-clone/config.json` 里设 `sources.articles.path` 并启用 |

Kimi、Antigravity、ChatGPT 等工具没有内置解析器。把这些对话导出成 `.md` / `.txt` / `.html`，再用 `import <path>` 导入。`refresh` 还可以从 RecallNest 拉取近期记忆（见下文）。

设置 `CLONE_WORKSPACE` 环境变量可以把 workspace 固定到一个路径，让 CLI 和 Skill 会话共享。

**重复运行时：**
- 不删任何文件。`ingest` 和 `refine` 各自记一份「自己写过哪些文件」的清单（workspace 根目录下的 `.ingest-manifest.json` 和 `.refine-manifest.json`，不会被上传）。清单里的文件不再反映来源时，会被挪到 workspace 里的 `.stale/<时间>/raw/` 或 `.stale/<时间>/refined/`，输出里写明挪到了哪里，挪回去就能撤销。不在清单里的文件一律不挪，哪怕它叫 `cc.jsonl`、`codex-user.md` 这种内置名字；工具要写同名文件时，会先把你的文件挪进 `.stale/`，不覆盖。`.stale/` 不会被当成语料读，也不在要上传的范围里，用不上了可以自己删掉。某个文件挪不动时，会点名、原地留着，整条命令以非零状态退出。
- 清单里的文件是工具自己的产物，每次运行都会重新生成。你手工改过其中某个文件（比如 `refined/cc-user.md`）的话，下次 `refine` 或 `ingest` 只要还产出它，就会用新内容替换，手改的部分不会保留。想留住手改的内容，请先把文件改名或移出 `raw/`、`refined/`。
- 有清单之前的旧 workspace 还没有 `.refine-manifest.json`：第一次 `refine` 什么都不挪，只把 `refined/` 里叫内置名字、可能已过期的文件列出来提示。
- `ingest` 顺利读完某个来源、这次一条都没有时，把上次写的 `raw/<来源>.jsonl` 挪进 `.stale/`。来源设成 `"enabled": false` 时，它的 `raw/` 文件和由它生成的 `refined/` 文件一起挪进 `.stale/`，关掉一个来源就不会再把它的旧语料带进上传范围。
- 某来源这次没读到（没写 `path`、目录不存在、不是目录，或者有读不了的文件或行、一条也没读出来）时，保留上次的 `raw/` 文件，并在输出里写明「本次没读到，沿用上次的 N 条」（英文输出为 not read this run … keeping the N entries）。之后 `refine` 会点名所有上一次 `ingest` 没更新的 `raw/` 文件。启用了却没写 `path` 的来源会在输出里点名，不再让整次运行报错退出。解析不了的行会跳过并计数。
- 某来源只读出一部分文件时，`raw/<来源>.jsonl` 会按读到的部分重写。如果旧文件里还有那些没读到的文件的记录，会先把旧文件整份挪进 `.stale/<时间>/raw/`，结尾汇总里写明去向（英文输出为 Partly read: … the earlier raw/<source>.jsonl is kept at …），挪回去就能恢复那些记录。
- `refine` 把上次自己写过、这次不再重写的文件挪进 `.stale/`；`refined/` 里不在它清单上的文件原样保留并点名。
- 没有 `raw/` 时 `refine` 以非零状态退出，不动 `refined/`，并提示 `refined/` 里是上一次 refine 的旧内容。
- `refine` 用每条 raw 的 `source` 拼输出文件名，所以这里只接受字母、数字、`-` 和 `_`，其余的跳过并计数。raw 行缺 `file` 字段时补成 `<来源>:<行号>`。消息正文不是字符串（对象、数字）时跳过并计数，不会写出 `[object Object]`。
- `readiness` 对相同正文只算一次，同一条的多份拷贝不算更多语料。英文主题关键词按整词匹配，复数（`agents`、`APIs`）和带版本号（`GPT4`）也算。
- workspace 同时就是 `articles` 目录时（不管两个路径怎么写：软链接、带 `..`、在不区分大小写的磁盘上大小写不同），`ingest` 不会把工具自己生成的 `corpus-readiness-report.md`、`test-cases.md`、`deploy-guide.md` 当语料读进去。
- `verify-template` 不会覆盖已有的 `test-cases.md`（里面可能有你填的分数），要覆盖加 `--force`。
- `init` 不带 `--target` / `--mode` 时沿用 `config.json` 里已有的值。
- `config.json` 存在却用不了（不是合法 JSON、顶层不是对象）时，每条命令都会报出文件路径和原因并停下，不再悄悄回落到默认来源；`init` 也不会覆盖它。带 BOM 保存的文件照常读取。

`bun run src/cli.ts quality` 作为 `readiness` 的兼容别名继续可用；输出和报告统一使用“语料就绪度”，因为这些指标衡量的是语料是否充分，不是分身质量。

> `refresh` 可以顺带从 [RecallNest](https://github.com/AliceLJY/recallnest) 导出近期记忆（作者自己的记忆系统；设 `RECALLNEST_CLI` 或安装在 `~/recallnest/lm`）。导出内容会先从 stdout 捕获到内存并完成脱敏，再首次写入 `refreshed/`。没装的话用 `--skip-recallnest`。

<details>
<summary><strong>MCP 工具（共 6 个，含一个兼容别名，同样需要 Bun）</strong></summary>

| 工具 | 说明 |
|------|------|
| `clone_ingest` | 扫描和采集语料 |
| `clone_refine` | 清洗和去重 |
| `clone_corpus_readiness` | 评估语料是否足以进入人格提取 |
| `clone_quality` | `clone_corpus_readiness` 的弃用兼容别名 |
| `clone_stats` | 显示统计 |
| `clone_read_corpus` | 读取清洗后的语料片段（默认只取 user 侧文本） |

MCP 工具的返回与命令行一致：`clone_ingest` 和 `clone_refine` 会列出挪进 `.stale/` 的文件和位置、这次没读到而沿用旧条目的来源、只读出一部分的来源、跳过的行数，`clone_refine` 还会指出哪些 raw 文件不是最近一次 ingest 更新的。工作区内的路径都写成相对路径。有两类路径保持原样：配置里没读到的来源目录（它在工作区之外；家目录缩写成 `~/`，其他位置照写全路径），以及配置报错里点名的 `config.json`。有文件挪不动时、`clone_refine` 找不到 `raw/` 时（此时 `refined/` 没有更新，`clone_corpus_readiness` 也会带上同一句提醒）、工具读写所需文件失败时（报错沿用系统原文，其中工作区路径改成相对路径），返回会标为错误（`isError`）。`config.json` 存在但读不了时绝不退回默认配置：服务启动时读一次配置，读不了就向 stderr 写一句和命令行相同的报错后以非零码退出（改了配置要重启服务）。若用 `createServer()` 自建服务、没有这一步启动读取，工具调用时发现配置读不了，会返回一条写明文件和原因的错误，服务不退出。

工具调用请逐个发，等上一条返回再发下一条：同时发出的调用不保证按发出的顺序执行，和 `clone_ingest` 一起发出的 `clone_refine` 可能先跑。

**MCP 配置（Claude Code）：**

```json
{
  "mcpServers": {
    "digital-clone": {
      "command": "bun",
      "args": ["run", "/path/to/digital-clone-skill/src/mcp-server.ts"],
      "cwd": "/path/to/digital-clone-skill"
    }
  }
}
```

</details>

<details>
<summary><strong>架构</strong></summary>

| 文件 | 职责 |
|------|------|
| `SKILL.md` | Claude Code Skill —— 完整 6 阶段流程（产品本体） |
| `src/cli.ts` | 可选 CLI 入口（Bun） |
| `src/mcp-server.ts` | 可选 MCP 工具（Bun） |
| `src/parsers.ts` | 多源 transcript 解析 |
| `src/ingest.ts` | 语料采集管道 |
| `src/sanitize.ts` | 写入前共用的敏感信息脱敏 |
| `src/refine.ts` | 全文哈希去重 + 二次脱敏 + 格式统一 |
| `src/readiness.ts` | 语料就绪度评估 + 报告 |
| `src/quality.ts` | 弃用 API 兼容层 |
| `src/templates.ts` | 验证和部署模板生成 |
| `src/config.ts` | 配置管理 |

</details>

---

## 致谢

| 来源 | 贡献 |
|------|------|
| Claude Code | 基础架构、CLI、MCP、解析器 |
| [RecallNest](https://github.com/AliceLJY/recallnest) | 对话记录解析器架构（本 skill 只带 Claude Code、Codex、Gemini CLI 历史文件三种解析器） |
| [@MinLiBuilds](https://x.com/MinLiBuilds) | Naval 克隆教程 —— 最初的灵感来源 |
| alchaincyf/nuwa-skill | 6 角度调研 + 三遍验证 |
| LvPengfei1/PersonaVault | 证据分级 + 能力边界 |

## 作者

作者是 **小试AI**（[@AliceLJY](https://github.com/AliceLJY)），公众号为 **我的AI小木屋**。

<img src="./assets/wechat_qr.jpg" width="200" alt="微信公众号二维码">

## 生态

**小试AI** 开源 AI 工作流生态的一部分：

| 项目 | 简介 |
|------|------|
| [recallnest](https://github.com/AliceLJY/recallnest) | MCP 记忆工作台（LanceDB + Jina v5） |
| content-publisher（私有仓） | 配图 + 排版 + 公众号发布 |
| [telegram-ai-bridge](https://github.com/AliceLJY/telegram-ai-bridge) | 自托管 Telegram 桥，可驱动 Claude Code / Codex / Agy / Kimi |
| [claude-code-studio](https://github.com/AliceLJY/claude-code-studio) | Claude Code 多会话协作平台 |
| cc-empire *(private)* | 完整的 Claude Code 工作流脚手架（规则 + 钩子 + agent） |
| [etwin-bot](https://github.com/AliceLJY/etwin-bot) | E-Twin Telegram bot —— 本 skill 的 1:1 实例化部署 |

## 许可证

MIT
