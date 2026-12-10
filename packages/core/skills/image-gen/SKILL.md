---
name: image-gen
description: 出图改图：文生图、角色/场景/道具/产品设定图、参考图反推、图生图编辑、批量。用户说画一张、出张图、配图/插画/海报，要三视图或设定图，或甩张图让你改时用。
---

# 生图

一个脚本 + 一堆提示词模板，直连 OpenAI 兼容接口出图。技能目录（本文件所在目录，也是 `gen.py` 所在目录）：

```
<技能目录>/gen.py            CLI 主入口
<技能目录>/templates.py      各模式的提示词模板、反推 prompt、预设加载
<技能目录>/presets.json      24 条成型模板（--preset 用）
<技能目录>/examples/         四个可抄的脚本样板（_api.py 是传输层）
```

这是 BadBot 自带的内置技能，跟着程序仓库走（`packages/core/skills/image-gen/`，随程序升级）。要改做法：改仓库、走 git、发版，**别去改某个实例 `data/workspace/skills/` 里的旧副本**。

## 前提：key 和环境

- `IMAGE_API_KEY`：必填，Bearer token。没配时 `gen.py` 直接报错并告诉你配在哪，不会静默失败。
- 出图地址默认 `https://sub.lapian.ai/v1/images/generations`。换服务用 `IMAGE_API_URL` 覆盖；`/v1/images/edits`、`/v1/chat/completions` 由它推导，也可用 `IMAGE_EDITS_URL` / `IMAGE_CHAT_URL` 单独指。
- 依赖：只要 `python3`（≥3.9）**标准库**，不用 pip 装东西；`curl` 只在手工探测接口时用得上。
- 想长期生效就写进 shell 配置，别写进脚本：

  ```bash
  echo 'export IMAGE_API_KEY=sk-...' >> ~/.zshrc   # bash 用户改 ~/.bashrc
  source ~/.zshrc
  python3 <技能目录>/gen.py --list                 # 能打印预设就是环境通了
  ```

  只在一台机器上临时跑，临时 `IMAGE_API_KEY=sk-... python3 gen.py "..."` 也行。**key 不写进脚本、不提交进 git、不贴进回复。**

## 落盘约定

- 图片写到**当前工作目录**下的 `images/`（不存在就建），文件名叫 `img-<时间戳>-<prompt 前 24 字>.png`，脚本把绝对路径打到 stdout。
- `-o` 给相对路径时相对**当前工作目录**；给绝对路径就照用（想写 `/tmp` 做试验才这么做）。
- **图片写到当前项目目录，不要写 `~/Desktop`、不要写 `/tmp`**。`/tmp` 会被清掉，桌面文件用户找不到也清理不掉。用户明确要某个位置时按用户说的写。
- 出完图用 `attach_file` 把那个路径附到回复里，不要只贴文字。

## 四条命令路径

```bash
# 1. 纯文生图
python3 <技能目录>/gen.py "提示词" -ar 16:9

# 2. 资产设定图（角色 / 场景 / 道具 / 产品）
python3 <技能目录>/gen.py "一个穿红裙子的卡通女孩角色" --mode character -o images/san-shitu.png

# 3. 参考图反推外观 → 直接拼成设定图
python3 <技能目录>/gen.py --ref ./ref.png --mode auto -o images/reverse.png

# 4. 图生图（真·编辑接口：保留原图像素结构，按指令改）
python3 <技能目录>/gen.py "把外套改成深蓝色风衣，背景保持纯白不变" --edit ./src.png -o images/edit-1.png
```

## 参数总览

| 参数 | 作用 |
|---|---|
| `-m` | 模型：`gpt-image-2.5-flare`（默认，便宜稳定）、`gpt-image-2.5-sunburst`、`gpt-image-2.6-flare`、`gpt-image-2`、`gpt-image-1.5` |
| `-ar` | 宽高比（16:9 / 9:16 / 1:1 / 4:3），只写进提示词，不是真实分辨率参数 |
| `-o` | 输出路径；相对路径相对当前工作目录，不给就 `images/img-<时间戳>-<slug>.png` |
| `--mode` | `character` / `scene` / `prop` / `product` / `auto`，见下 |
| `-r`、`--ref` | 参考图路径：先反推主体静态外观，再按模式拼设定图 |
| `--edit` | 图生图：源图路径，走 `/v1/images/edits`，按 prompt 指令改原图（不能加 `--mode`/`--preset`/`--ref`） |
| `--mask` | 配合 `--edit` 的蒙版路径；**实测不做像素级锁定**，能用但别指望它 |
| `--no-guard` | `--edit` 时不追加「保留原图结构…」那句保真句 |
| `--style` | 画风提示，写进模板顶部「描述：…」（默认不写） |
| `--preset`、`--set` | 用成型模板；`--set 键=值` 填 `{{占位符}}`，可重复 |
| `--list` | 列出所有模式和提示词预设 |
| `--guide [character\|scene\|prop\|product]` | 打印叙事式 description 的写法和示例 |
| `--dry-run` | 只打印最终 prompt / 编辑请求体，不调接口不出图（省额度、调措辞时先看这个；不需要 key） |
| `--json` | 输出元数据：生成给 `file`/`bytes`/`size`/`model`/`aspect`/`mode`/`preset`/`ref`/`rendered_prompt`/`reverse`；`--edit` 给 `size`/`endpoint`/`edit{source,mask,instruction,guard}` |

## 什么时候用哪个模式

| 用户说的话 | 调用 |
|---|---|
| 「出角色三视图」「角色设定图」「四视图」「人物 model sheet」「定妆图」 | `--mode character` |
| 「道具三视图」「道具设定图」「物件多角度」 | `--mode prop` |
| 「产品多角度图」「产品参考图」「商品目录图」 | `--mode product` |
| 「场景设定图」「场景概念图」「空镜参考」 | `--mode scene` |
| 「照这张图出套设定图 / 把这个角色做成三视图」 | `--ref <图>`；类型拿不准就 `--mode auto` |
| 「把这张图里的 X 改掉 / 换个颜色 / 去掉某物 / 给它加个帽子」 | `--edit <图>` + 指令当 prompt |
| 只是想画一张画 / 插画 / 海报 / 配图 | 不加 `--mode` |

`--mode auto` 按话术（角色/道具/产品/场景 + 三视图/设定图/参考图等词）猜类型，猜不到就退回纯文生图。**普通生图不要加 `--mode`**，加了就等于把这句话当资产描述塞进设定表模板。

## 每种模式拼了什么

模板在 `templates.py`，顺序是：模式契约 → 用户描述 → 布局 → 防崩/光照/背景 → 反向提示词。用户那句话永远原样保留，脚本只在前后加段落。

- **character**：`输出类型：角色设计参考图 / character model sheet（制作定妆用），不是剧情剧照，不是电影分镜` → 「角色外观（仅人物本体，忽略其中的背景/场景描述）：<描述>」→ 横版 16:9 四格：左侧约 40% 为正面胸像特写，右侧三个等宽面板为正面 / 四分之三侧面 / 背面 A-Pose 全身、脚完整入画；全图纯白无缝背景 `#FFFFFF`，无地面线无场景元素 → 四格身份一致、五官对称、五指、柔和均匀影棚光、中性平静表情（忽略描述里的情绪词）→ 禁止水印/文字/Logo/场景背景/环境道具/地面延伸/电影感散景/彩色或渐变背景。
- **scene**：画风前缀（如有）→「标志性场景的视觉参考。」→ 描述 → `空间透视正常，陈设固定，光影统一`，严格保留日/夜/黄昏/黎明与内/外状态标签 → 禁止水印/文字/Logo。场景**不套白底**，环境照画。
- **prop**：画风前缀 →「道具的多视角展示。」→ 描述 →「三视图水平排列于纯净浅灰背景：左侧正面全视图、中间 45° 侧视图体现立体感、右侧关键细节特写」→「外观结构完整，焦点清晰」→ 禁止水印/文字/Logo。
- **product**：画风前缀 →「产品的标准参考图。」→ 描述 →「标准多角度产品参考图，纯净浅灰背景、均匀棚拍布光：正面、45° 侧面、背面三视图水平排列，下方一排关键细节特写（logo、文字、材质、接缝）」→ 保真句「logo、文字、配色、材质、比例与结构不得改变或臆造，不得重新设计、臆造或美化产品本体；各视图为同一件产品」→ 禁止水印/文字/Logo。

`--mode` 不给 `-ar` 时默认按 `16:9` 出图（设定表是横排版式）；显式传 `-ar` 以用户为准。实测接口返回 1672×941。

## 参考图反推（`--ref`）

1. 本地图 base64 塞进 `/v1/chat/completions`，模型 `gpt-6.2-sol`（`templates.REVERSE_MODEL` 可改）；
2. system prompt 要求它「图片是唯一事实来源，只描述看得见的静态外观，不编剧情不猜情绪；原图若是四视图/三视图就合并各视图信息、忽略格子和水印；只返回 `asset_type`/`asset_name`/`description`/`style_hint` 四个字段的 JSON」；
3. 拿到的 `description` 当资产描述、`style_hint` 当画风前缀，再用对应模式模板拼成设定图。

实测 ~6 秒反推完（比出图快）。给 `--ref` 同时给一段 prompt 时，那段话作为「补充要求：…」接在反推描述后面；反推把图标/logo 判成 `prop` 时，显式 `--mode character` 锁类型。

## 图生图（`--edit`）：真·编辑接口

探测结果（2026-11-24，直连 `sub.lapian.ai`）：

- `POST /v1/images/edits` 存在、OpenAI 兼容。`gpt-image-*` 全系都能跑，单张 19–24 秒。
- 两种请求体都吃：multipart（`-F image=@src.png -F prompt=…`）或 JSON `{"images":[{"image_url":"data:image/png;base64,…"}]}`。JSON 里 `images` 必须是**对象数组**，直接塞 data URL 字符串会 `400 Invalid type for 'images[0]': expected an object`。`gen.py` 用 JSON。
- `GET /v1/images/edits` → 404（只能 POST）；`/v1/images/edit`、`/v1/image/edits`、`/v1/images/variations` 全 404。
- 别家的编辑端点没有：`gemini-2.5-flash-image`/`seedream-4.0`/`doubao-seedream-4-0`/`gpt-image-3` 都 `400 Model X is not supported on /v1/images/generations or /v1/images/edits`。
- 错误码：无 key / 错 key → `401 {"error":"Invalid API key"}`；空 prompt → `400 Invalid request: prompt is required`；没图 → `400 Invalid request: image is required`。

语义与限制（实测）：

- 输出尺寸 = 源图尺寸；构图/版式/姿势/五官/头发基本不动，改动落在指令指的地方。
- **背景会被顺手改掉**：同一条指令不点背景，白底可能变黑底。把背景写进指令才行——「背景保持纯白 #FFFFFF 不变」实测白底保住。`--edit` 默认追加「保留原图结构…」，但模型对背景这种大面积改变倾向更强，指令里点名才靠谱。
- **`--mask` 不做像素级锁定**：喂全不透明蒙版（理论上一像素都不该改）照样换颜色，还在边缘留一圈彩色毛边。要局部就靠指令描述位置，蒙版当不了保险。
- 与 `--ref` 的分工：`--ref` 是「反推外观 → 用文字重画」，像素全丢，logo/文字必走形；`--edit` 是把原图真的喂进去，结构保真。改一张具体图用 `--edit`，按参考图另出一套设定图才用 `--ref`。
- 不叠模板：`--edit` 与 `--mode`/`--preset`/`--ref` 互斥（直接报错退出），指令就是 prompt；`-ar` 在编辑模式下无效（只打一行提示）。
- 文件名同样是 `img-<时间戳>-<指令前 24 字>.png`，落在 `images/`。

## 提示词库 / 预设（`--preset`）

`presets.json` 里是 24 条成型模板，`--list` 可查：`character-portrait`、`character-turnaround`、`character-three-view`、`character-expression-sheet`、`character-outfit-variants`、`prop-sheet`、`empty-scene`、`reverse-scene`、`single-shot-storyboard`、`dialogue-ots`、`motivated-camera-move`、`sequence-board-4-panel`、`script-visual-breakdown`、`character-asset-spec-card`、`scene-reference-pack`、`timed-single-shot-storyboard`、`char_portrait`、`scene_concept`、`poster_keyart`、`cinematic_still`、`character_turnaround`（自动带 `--mode character`）、`prop_sheet`（=`--mode prop`）、`product_hero`（=`--mode product`）、`storyboard_frame`。

```bash
python3 <技能目录>/gen.py "一块祖传玉佩，拇指大小，羊脂白玉" --preset prop-sheet
python3 <技能目录>/gen.py --preset character-portrait --set 人物身份与年龄段=二十出头的女侠 -o images/portrait.png
python3 <技能目录>/gen.py --preset cinematic_still      # 不给 prompt 就原样打印模板，自己改完再发
```

`{{…}}` 是填空位：给位置参数就一次性替换掉所有空位，`--set 键=值` 按名字精确填，都不给就保留原样。

## 写 description 的约定（`--guide`）

- 叙事段落，不写关键词堆叠。只写看得见的特征，不改变已有身份特征，不加没给的剧情。
- 表情中性：角色定妆图要平静、平视、头正；情绪词会被模板显式忽略，留给分镜阶段。
- 负面词只列实体排除项（水印/多余文字/Logo/场景元素），不写「高质量、4K」这类质量词——对现代模型近于噪声。
- 画风要统一时用 `--style`，别在描述里塞「大师级构图」，那会把白底设定图带成剧照。
- 拿不准怎么写就先 `--guide`（或 `--guide character`）看模板期望的写法。

## examples/ 四个脚本

| 脚本 | 干什么 |
|---|---|
| `_api.py` | 传输层：`call(path, payload)`（429/5xx 退避 2/4/8 秒，401/403 立刻抛 `ApiError`）、`data_url()`、`save_png()`、`url_of()`。写自己的脚本时 `import _api` 或抄走。`python3 _api.py ping` 能验证 key 和网络。 |
| `01_single.py` | 最简文生图，改 `MODEL`/`PROMPT`/`OUT` 三个变量就跑。 |
| `02_batch.py` | 批量 + 并发：提示词写在文件里或 `--jobs x.json`，`--concurrency` 默认 5，每条失败再兜一次，输出 `batch-<序号>-<name>.png`，末尾打成功/失败统计和总耗时。 |
| `03_edit.py` | 图生图：源图 base64 塞 `images[]`，也可以 `python3 03_edit.py 源图.png "指令"`。 |

## 什么时候该自己写脚本，别敲 CLI

- 一次要好几张（≥3）：CLI 得循环调，脚本能并发。**可并发，实测 5 张同时没问题**。
- 要后处理：裁切、拼图、加水印、改名归档、按 JSON 记元数据。
- 要组合多个步骤：先反推再编辑、先生成再自检再重生成、同 prompt 多模型对比。
- 提示词清单在 JSON/CSV 里，要按自己的数据结构跑。

写脚本就 `import _api`（同目录），或者照它抄：`POST` + `Authorization: Bearer $IMAGE_API_KEY` + `Content-Type: application/json`；文生图 `{"model":…,"prompt":…,"n":1,"response_format":"b64_json"}`；图生图再加 `"images":[{"image_url":"data:image/png;base64,…"}]`，可选 `"mask":{"image_url":…}`。返回体 `{"data":[{"b64_json":"iVBOR…"}],"size":"1672x941",…}`，图在 `data[0].b64_json`，单张 1–3 MB。

## 错误码怎么处理

| 码 | 含义 | 处理 |
|---|---|---|
| 401 / 403 | key 无效 / 没权限 | **不重试**，直接报错；让用户检查 `IMAGE_API_KEY` 和模型名，别反复重试烧额度 |
| 400 | 参数错（模型名不支持、prompt/image 缺失、`images` 类型错） | 不重试，读 `error` 里的话改请求体 |
| 408 / 409 / 425 / 429 | 限流、临时冲突 | 退避重试（2/4/8/16 秒，共 4 次） |
| 500 / 502 / 503 / 504 / 超时断连 | 上游抖动 | 同样退避重试，4 次仍失败再报 |
| 脚本退出码 3 | 没配 `IMAGE_API_KEY` | 按提示配环境变量，别去改脚本塞 key |
| 脚本退出码 5 | 参考图 / 源图 / 蒙版路径不存在 | 先确认路径，相对路径是相对**当前工作目录** |
| 脚本退出码 2 | 参数冲突（如 `--edit` 配 `--mode`） | 按 stderr 的提示拆开调用 |

## 坑

- `size`、`quality` 参数被上游忽略，想要比例只能用 `-ar` 写进提示词，返回尺寸未必精确等于该比例。
- 接口单次只返一张（`n=1`），要多张就并发多调几次。并发默认 5，别串行排队。
- 编辑单张 19–24 秒，超时别设太短（脚本给 600 秒）；源图几 MB 时上行也慢。
- 图生图的两个坑（背景会被顺手换掉、`--mask` 不锁像素）见上面「图生图」那节。
- 反推会把图标/logo 类图判成 `prop`（孤立物件），要按角色处理就显式给 `--mode character`。
- 别在技能目录里写图：脚本默认写当前工作目录的 `images/`，跑完看 stdout 给的绝对路径。

## 自检

```bash
python3 <技能目录>/gen.py --list                              # 不碰网络
python3 <技能目录>/gen.py "一块祖传玉佩" --mode prop --dry-run  # 看最终 prompt，不出图
python3 <技能目录>/gen.py "a red apple on a white table" --json   # 真出图，看 file/bytes
python3 <技能目录>/examples/_api.py ping                      # key 与网络是否通
```

返回 0、文件大于 100 KB 就算通。失败先看 stderr：`HTTP 401` 是 key，`没有配置环境变量 IMAGE_API_KEY` 是环境变量，`参考图不存在` / `源图不存在` 是路径，`HTTP 5xx` 重试后仍失败就换模型再试一次。
