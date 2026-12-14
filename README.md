# pi-opencode-go-models

pi 扩展：每次启动时拉取 OpenCode Go 的实时模型列表，用**全部模型完整替换** pi 内置 `opencode-go` provider 的模型列表：所有聊天模型（不按价格过滤，上游价格原样写入 pi 的 `cost`）进入 `getModels()`，所有 `decision` 模型作为 classifier 进入 `getAllModels()`。登录凭据和流式实现保持不变。网络异常时回退到本地缓存。

除被替换后的模型列表外，不添加任何 UI：没有斜杠命令、通知、状态栏项或登录入口。

## 安装

项目是一个单文件扩展，入口在 `package.json` 的 `pi.extensions` 中声明：

```json
{ "pi": { "extensions": ["./index.ts"] } }
```

从本目录的上级目录执行：

```sh
pi install ./pi-opencode-go-models
```

也可以直接把目录复制或链接到 pi 的全局扩展目录：

```sh
ln -s /path/to/pi-opencode-go-models ~/.pi/agent/extensions/pi-opencode-go-models
```

pi 通过 jiti 直接加载 TypeScript，无需构建。用 `pi --list-models opencode-go` 验证；启动日志或诊断文件不输出密钥。

## 配置

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `OPENCODE_GO_MODELS_URL` | `https://opencode.ai/inference/go/v1/models` | 模型列表接口，需返回 `{ "data": [...] }` |
| `OPENCODE_GO_MODELS_CACHE_DIR` | 扩展目录下的 `.cache/` | 缓存与状态文件目录 |

认证沿用内置 `opencode-go` provider 的 `/login` 凭据或 `OPENCODE_API_KEY`，扩展本身不注册 `oauth`，也不读取或写入密钥。没有可用凭据时模型仍会被注册，只是在选择模型时显示为不可用。

## 启动流程

1. `GET` 模型列表，8 秒超时，请求头带 `User-Agent: pi-opencode-go-models/1.0` 和 `x-opencode-session: pi-go-models-<pid>`。
2. 校验响应结构：`data` 为非空数组；逐行校验本扩展读取的字段，忽略其他字段。空列表、无效 JSON、非 2xx，或响应中没有任何可用的聊天模型，都视为拉取失败。
3. 聊天模型（缺少 `type` 或 `type: "chat"`）全部保留，不再按价格过滤；`decision` 行映射为 pi classifier 模型；`embedding` 行跳过（pi 没有 embedding 模型类型，该 provider 也没有 embedding 流实现），其 id 记录在状态文件的 `skippedIds` 中。
4. 成功时写入 `.cache/models.json`（保存全部上游行的规范化副本），并用实时模型完整替换内置 provider 的模型列表；失败时读取该缓存继续替换（缓存里没有可用聊天模型时视为无效缓存）。实时列表里没有的内置聊天模型不再出现；实时列表没有任何 `decision` 行时，保留内置 classifier 模型。
5. 总是尽力写入 `.cache/status.json`（只读目录不会影响扩展）。

替换是整体的：provider 的聊天模型列表完全等于本次解析出的实时聊天模型列表；classifier 列表等于本次解析出的 `decision` 模型（无 `decision` 行时沿用内置的）。内置模型的认证与流式实现仍然沿用。`decision` 行固定使用 `typesafe-system-one` wire 和 `compat`；`baseUrl` 优先取上游 `api.systemone.base_url`，缺失时回退同 id 的内置 classifier，内置没有该 id 时取任一内置 classifier 作模板。名称、价格、输入模态与上下文窗口以实时行为准（缺失时才回退同 id 内置模型，模板只提供 wire/baseUrl/compat）。

`.cache/` 仅用于诊断，可安全删除。`models.json` 带 `version` 字段，旧版本缓存会被忽略。

## 字段映射

上游 API 块按以下优先级映射到 pi 的 wire API：

| 上游字段 | pi `api` |
| --- | --- |
| `api.messages` | `anthropic-messages` |
| `api.responses` | `openai-responses` |
| `api["chat-completions"]` | `openai-completions` |
| `api["generate-content"]` | `google-generative-ai` |

没有可用 API 块的行会被丢弃。`anthropic-messages` 的上游 `base_url` 以 `/v1` 结尾时会被去掉该后缀：上游 roster 给的是 AI SDK 风格地址，而 pi 的 Anthropic 客户端会自行追加 `/v1/messages`，不处理会拼出 `/v1/v1/messages`。上游字段缺失时，回退到同 id 的内置模型，再回退到默认值：

| 字段 | 来源 | 默认值 |
| --- | --- | --- |
| `name` | 上游 `name` → 内置 `name` | id |
| `cost.*` | 上游 `cost.text`（含 `overrides` 转换出的上下文阶梯价 → `cost.tiers`）→ 内置 cost | `0` |
| `contextWindow` | 上游 `limit.context` → 内置 | `128000` |
| `maxTokens` | 上游 `limit.output` → 内置 | `16384` |
| `input` | 上游 `modalities.input` 中的 `image` / `image/*` → 追加 `image` | `["text"]` |
| `reasoning` | `capabilities.reasoning.supported === true` | `false` |

内置模型的 pi 专有字段（`compat`、`inputLimits`、`promptCache`、`headers`、`cost.tiers` 等）在 wire API 未变化时保留，因此请求行为不会因为刷新而退化。若 wire API 改变，则不再套用旧配置。

推理等级使用 pi 的 `thinkingLevelMap`：上游 `capabilities.reasoning.effort` 中被 pi 支持的等级（`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）映射为同名值，其余等级标为 `null`（隐藏）；上游的 `none` 映射为 `off`（`"none"`），否则 `off` 沿用内置映射。上游没有 effort 列表时沿用内置模型的映射。

`cost.text.input.cache.write` 可以是数字或对象；取第一个数字值作为 `cacheWrite`。上游 `cost.text.input.overrides` / `cost.text.output.overrides` 中按 `when.context.gt` 分档的价格会转换为 pi 的 `cost.tiers`（按阈值排序，缺失字段沿用基础价）。

## 失败处理

| 情况 | 结果 |
| --- | --- |
| HTTP 非 2xx、超时、DNS 失败 | 缓存回退，状态文件 `error` 记录原因 |
| 无效 JSON / 结构不符 / 空列表 | 缓存回退 |
| 聊天行存在但没有可映射的 API，或没有任何聊天行 | 缓存回退 |
| 缓存自身没有可用的聊天模型 | 忽略缓存，`source: "unavailable"` |
| 无缓存可用 | `source: "unavailable"`，不做替换，内置目录保持原样 |
| 缓存目录不可写 | 忽略写入错误，仍使用本次拉取结果 |

`status.json` 的 `source` 为 `live`、`cache` 或 `unavailable`；`removed` 列出所有未出现在替换列表中的内置聊天模型 id；`classifierIds`、`skippedIds`（embedding）分别列出 classifier 与被跳过的 id。

## 与 omp 版本的差异

- pi 的 `ExtensionAPI` 没有 `zod`，字段校验由本地类型守卫完成，无额外依赖。
- pi 用 `thinkingLevelMap` 表达推理等级，而不是 omp 的 `thinking: { mode: "effort", efforts }`。
- pi 中 `registerProvider(name, { models })` 会替换 provider 的全部模型；本扩展改为注册一个基于内置 provider 派生的完整 provider，仅保留其认证与流式实现，模型列表则完全由实时 roster 构成（全部聊天模型 + 全部 decision/classifier 模型）。
