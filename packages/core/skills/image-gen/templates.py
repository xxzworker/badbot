"""资产设定图 / 提示词模板（搬自 reel 项目，措辞照抄，只去掉按资产 name/style 拼接的部分）。

来源：
- ``lib/prompt_builders.py``：布局句（_CHARACTER_LAYOUT / _PROP_LAYOUT / _PRODUCT_LAYOUT）、
  防崩（_CHARACTER_GUARD / _SCENE_GUARD / _PROP_GUARD / _PRODUCT_GUARD）、
  反向提示词（_NEGATIVE_TAIL_*）、画风前缀（_style_prefix）。
- ``lib/studio_prompt_modes.py``：模式契约（character_sheet / prop_sheet / product_sheet /
  scene_sheet）与按话术识别模式的兜底正则。
- ``lib/reverse_prompt.py``：sheet 模式的反推 system prompt 与用户指令。
- ``agent_runtime_profile/.claude/skills/generate-assets/SKILL.md``：叙事式 description 写法。
- ``frontend/src/data/prompt-library.ts``、``frontend/src/pages/studio/presets.ts``：
  成型模板，已结构化成同目录的 presets.json。

只有提示词文本和语感是从 reel 搬来的，没有任何 reel 的代码依赖。
"""

from __future__ import annotations

import json
import os
import re

# ---------------------------------------------------------------------------
# 一、共同约定：叙事式 description（generate-assets/SKILL.md「共同约定」）
# ---------------------------------------------------------------------------

COMMON_RULES = (
    "所有资产 description 用叙事式段落，不写关键词列表；"
    "只补充可直接看见的特征，不改变已有身份特征，不添加未提供的剧情内容。"
)

DESCRIPTION_GUIDE = {
    "character": (
        "用连贯段落描述外貌、服装、气质，包含年龄、体态、面部特征、服饰细节。\n"
        "表情保持中性：定妆图要求平静表情、眼神平视镜头（不仰头、不挑眉、不侧目）；"
        "不要写带剧情情绪的表情（玩世不恭、防备、审视、疏离等），情绪留给镜头阶段由分镜 prompt 控制。\n"
        "示例：二十出头的女子，身材纤细，鹅蛋脸上有一双清澈的杏眼，柳叶眉微蹙时带着几分忧郁。"
        "身着淡青色绣花罗裙，腰间系着同色丝带，显得端庄而不失灵动。"
    ),
    "scene": (
        "用连贯段落描述形态、光线、氛围，突出能跨场景识别的独特特征。\n"
        "示例：村口的百年老槐树，树干粗壮需三人合抱，树皮龟裂沧桑。主干上有一道明显的雷击焦痕，"
        "从顶部蜿蜒而下。树冠茂密，夏日里洒下斑驳的树影。"
    ),
    "prop": (
        "用连贯段落描述形态、质感、细节，突出能跨场景识别的独特特征。\n"
        "示例：一块翠绿色的祖传玉佩，约拇指大小，玉质温润透亮。表面雕刻着精致的莲花纹样，"
        "花瓣层层舒展。玉佩上系着一根红色丝绳，打着传统的中国结。"
    ),
    "product": (
        "用连贯段落描述产品形态、材质、配色、标识细节，logo / 文字按实物原样写清楚；"
        "产品本体不得重新设计、臆造或美化。"
    ),
}


def description_guide(mode: str | None = None) -> str:
    """输出叙事式 description 的写法（给 SKILL.md 引用，也给 --guide 打印）。"""
    keys = [mode] if mode in DESCRIPTION_GUIDE else list(DESCRIPTION_GUIDE)
    blocks = ["资产描述写法（叙事式段落，不写关键词堆叠）：", COMMON_RULES, ""]
    for k in keys:
        blocks.append(f"[{k}]\n{DESCRIPTION_GUIDE[k]}")
        blocks.append("")
    return "\n".join(blocks).rstrip() + "\n"


# ---------------------------------------------------------------------------
# 二、角色：issue #353 的四视图 16:9 布局
# ---------------------------------------------------------------------------

# 白底/设定图约束写死且靠前权重：description 或项目 style 常带「场景背景」「电视剧构图」，
# 会与设定图抢语义，导致有时画环境、有时白底——layout 必须明确压过 description 里的背景句。
_CHARACTER_SHEET_MODE = (
    "输出类型：角色设计参考图 / character model sheet（制作定妆用），不是剧情剧照，不是电影分镜。"
)
_CHARACTER_LAYOUT = (
    "构图强制：横版 16:9 四格设定表。"
    "全图统一纯白无缝背景 #FFFFFF（seamless pure white studio），无地面线、无阴影落地场景、"
    "无室内外环境、无健身房/器械/家具/街道等任何场景元素。"
    "左侧约 40% 宽为正面胸像特写（面部、发型、配饰、上装清晰）；"
    "右侧三个等宽面板为正面 / 四分之三侧面 / 背面的 A-Pose 全身视图，脚完整入画。"
)
_CHARACTER_GUARD = (
    "四个面板中角色面部、发型、服装、配饰与体型比例完全一致；五官对称、手指完整为五指、肢体比例协调。"
    "若角色描述中出现背景/场景/环境/光线氛围用语，一律忽略，不得画入任何面板。"
    "布光：柔和均匀影棚光，浅阴影，保证轮廓与衣褶可读，禁止戏剧化场景光。"
    "表情与姿态：全部面板统一为中性平静表情、眼神平视镜头、头部端正（不仰头、不低头、不侧目、不挑眉）；"
    "若角色描述中出现情绪/态度类神情（玩世不恭、防备、审视、疏离、试探、挑衅等），一律忽略，只呈现中性表情。"
)
_NEGATIVE_TAIL_CHARACTER = (
    "画面避免：水印、多余文字、Logo、场景背景、环境道具、健身房器械、室内陈设、"
    "地面延伸、电影感散景、剧照构图、彩色背景、渐变背景。"
)

# ---------------------------------------------------------------------------
# 三、场景
# ---------------------------------------------------------------------------

_SCENE_GUARD = (
    "空间透视正常，陈设固定，光影统一。"
    "严格保留描述中的状态标签（日/夜/黄昏/黎明与内/外/内外过渡），不要自行改写时间或空间属性。"
)

# ---------------------------------------------------------------------------
# 四、道具 / 产品
# ---------------------------------------------------------------------------

_PROP_LAYOUT = "三视图水平排列于纯净浅灰背景：左侧正面全视图、中间 45° 侧视图体现立体感、右侧关键细节特写。"
_PROP_GUARD = "外观结构完整，焦点清晰。"
_PRODUCT_LAYOUT = (
    "标准多角度产品参考图，纯净浅灰背景、均匀棚拍布光：正面、45° 侧面、背面三视图水平排列，"
    "下方一排关键细节特写（logo、文字、材质、接缝）。"
)
# 产品保真核心句：与 reel 的 _PRODUCT_FIDELITY_CORE 同措辞，调优只改这一处。
_PRODUCT_FIDELITY_CORE = "logo、文字、配色、材质、比例与结构不得改变或臆造"
_PRODUCT_GUARD = (
    f"产品外观必须忠实于用户描述：{_PRODUCT_FIDELITY_CORE}，不得重新设计、臆造或美化产品本体；"
    "各视图为同一件产品。"
)

# 反向提示词：只列实体排除项，不写质量词（质量词对现代生成模型近于噪声，且稀释权重）。
_NEGATIVE_TAIL_ASSET = "画面避免：水印、多余文字、Logo。"


def _style_prefix(style_hint: str = "") -> str:
    """画风前缀：两者都为空时返回空串（reel 的 _style_prefix 同构）。"""
    hint = (style_hint or "").strip()
    return f"描述：{hint}\n\n" if hint else ""


# ---------------------------------------------------------------------------
# 五、模式拼装
# ---------------------------------------------------------------------------

MODE_CHOICES = ("character", "scene", "prop", "product")
MODE_ALIASES = {
    "character": "character",
    "character_sheet": "character",
    "char": "character",
    "role": "character",
    "scene": "scene",
    "scene_sheet": "scene",
    "prop": "prop",
    "prop_sheet": "prop",
    "item": "prop",
    "product": "product",
    "product_sheet": "product",
    "商品": "product",
}
MODE_LABELS = {
    "character": "角色设计参考图（16:9 四格：胸像特写 + 正面/四分之三侧/背面 A-Pose）",
    "scene": "场景设定参考图（保留环境与空间光色）",
    "prop": "道具三视图（浅灰底横排：正面 / 45° 侧视 / 关键细节特写）",
    "product": "产品多角度参考图（正面/45°/背面 + 细节特写，保真）",
}
# 设定表本身是横排版式，模式默认按 16:9 出图；用户显式给 -ar 时以用户为准。
MODE_DEFAULT_ASPECT = {"character": "16:9", "scene": "16:9", "prop": "16:9", "product": "16:9"}


def normalize_mode(raw: str | None) -> str | None:
    """模式别名归一；空 / 未知返回 None（= 纯文生图）。"""
    if not raw:
        return None
    return MODE_ALIASES.get(raw.strip().lower())


def build_mode_prompt(mode: str, description: str, style_hint: str = "") -> str:
    """把用户描述拼成 reel 那套资产设定图 prompt（布局 / 光照 / 背景 / 禁止项）。"""
    desc = (description or "").strip()
    style_block = _style_prefix(style_hint)
    if mode == "character":
        blocks = [_CHARACTER_SHEET_MODE, f"{style_block}角色外观（仅人物本体，忽略其中的背景/场景描述）：\n{desc}"]
        blocks += [_CHARACTER_LAYOUT, _CHARACTER_GUARD, _NEGATIVE_TAIL_CHARACTER]
        return "\n\n".join(blocks)
    if mode == "scene":
        return "\n\n".join(
            [
                f"{style_block}标志性场景的视觉参考。",
                desc,
                _SCENE_GUARD,
                _NEGATIVE_TAIL_ASSET,
            ]
        )
    if mode == "prop":
        return "\n\n".join(
            [
                f"{style_block}道具的多视角展示。",
                desc,
                _PROP_LAYOUT,
                _PROP_GUARD,
                _NEGATIVE_TAIL_ASSET,
            ]
        )
    if mode == "product":
        return "\n\n".join(
            [
                f"{style_block}产品的标准参考图。",
                desc,
                _PRODUCT_LAYOUT,
                _PRODUCT_GUARD,
                _NEGATIVE_TAIL_ASSET,
            ]
        )
    return description


# 按话术识别模式的兜底正则（studio_prompt_modes.resolve_studio_prompt_mode 同款）。
_MODE_PATTERNS = (
    ("character", r"角色.{0,8}(?:三视图|四视图|多视图|设定图|模型表|turnaround|model sheet)|定妆"),
    ("prop", r"(?:道具|物件|prop).{0,8}(?:三视图|四视图|多视图|设定图|model sheet)"),
    ("product", r"(?:产品|商品|product).{0,8}(?:三视图|四视图|多角度|参考图|sheet)"),
    ("scene", r"(?:场景|环境|scene).{0,8}(?:设定图|概念图|参考图|concept|sheet)"),
)


def detect_mode(text: str) -> str | None:
    """不指定 --mode 时按话术猜模式；猜不到返回 None（保持纯文生图）。"""
    t = (text or "").casefold()
    for mode, pat in _MODE_PATTERNS:
        if re.search(pat, t):
            return mode
    return None


# ---------------------------------------------------------------------------
# 六、反推（reel lib/reverse_prompt.py 的 sheet 模式）
# ---------------------------------------------------------------------------

REVERSE_SYSTEM = (
    "你是短剧资产设定助手。根据用户上传的图片，抽出可用来重新生成同类资产设定图的外观描述。"
    "图片是唯一事实来源；先确认图片中实际可见的主体，再填写结构化字段。"
    "只描述看得见的静态外观，不编造剧情、情绪、台词或拍摄花絮，不用资产类型或题材原型替换图片主体。"
    "如果原图已经是四视图/三视图设定表，合并各视图中相同主体的信息，忽略格子布局、文字标注和水印。"
    "媒介和画风按原图写，不要改判成另一种；图片中没有的飞机、车辆、人物或场景不得添加。"
    "只返回一个包含 asset_type、asset_name、description、style_hint 四个字段的合法 JSON 对象，不要分析过程。"
)


def reverse_instruction(locked_type: str | None = None) -> str:
    """视觉模型用户指令：抽外观，不写最终 sheet 模板（逐句搬自 build_reverse_prompt_instruction）。"""
    if locked_type is None:
        type_instr = (
            "先判断主体是人物(character)、场景(scene)、道具(prop)还是产品(product)。"
            "有清晰人物主体→character；环境/空间→scene；孤立物件→prop；包装/商品→product。"
        )
    else:
        type_instr = f"这是{locked_type}资产，asset_type 必须原样返回 {locked_type}，不要改判。"

    return (
        f"{type_instr}\n"
        "图片是唯一事实来源。必须先核对图片中实际可见的主体，再填写字段；"
        "不得根据资产类型、题材或常见角色原型凭空替换主体，不得添加图片中不存在的飞机、车辆、人物或场景。\n"
        "必须只输出一个合法 JSON 对象，并且必须包含以下四个字段：\n"
        "0. asset_type：只能是 character、scene、prop、product；"
        "如果指定了资产类型，必须原样返回指定值。\n"
        "1. asset_name：2-8 字中文名，突出图片中可辨认的主体特征；看不清或没有专名时留空。\n"
        "2. description：只写图片中实际看见的静态外观（五官/体态/发型/服装/配饰，或空间结构/陈设/光色，或物件材质/结构）。"
        "如果原图是四视图/三视图设定表，将各视图中相同主体的信息合并；忽略格子布局、水印、字幕和剧情表情。"
        "人物统一按中性平静表情描述，不要写情绪态度。\n"
        "3. style_hint：只写原图实际媒介和画风，按看见的写，不要默认某一种，也不要改判成另一种。\n"
        "不要输出四视图布局句、不要输出完整生成 prompt，那些由系统模板拼接。"
    )


REVERSE_MODEL = "gpt-6.2-sol"


# ---------------------------------------------------------------------------
# 七、提示词库 / 预设（presets.json）
# ---------------------------------------------------------------------------

PRESETS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "presets.json")


def load_presets() -> list[dict]:
    with open(PRESETS_PATH, encoding="utf-8") as f:
        return json.load(f)


def find_preset(preset_id: str) -> dict | None:
    for item in load_presets():
        if item["id"] == preset_id:
            return item
    return None


def list_presets_text() -> str:
    lines = ["可用预设（--preset <id>）：", ""]
    for item in load_presets():
        extra = f" → --mode {item['mode']}" if item.get("mode") else ""
        lines.append(f"  {item['id']:<32} [{item['category']}] {item['title']}{extra}")
    lines.append("")
    lines.append("模板里 {{…}} 是填空位：用 --set 键=值 填，或用位置参数一次性替换。")
    return "\n".join(lines)


PLACEHOLDER_RE = re.compile(r"\{\{(.*?)\}\}")


def fill_placeholders(template: str, values: dict[str, str] | None = None, inline: str | None = None) -> str:
    """填模板占位符。values 按占位符名覆盖；inline 单值模式填掉所有占位符。"""
    values = {k.strip(): v for k, v in (values or {}).items()}

    def sub(m):
        key = m.group(1).strip()
        if key in values:
            return values[key]
        return inline if inline is not None else m.group(0)

    return PLACEHOLDER_RE.sub(sub, template)
