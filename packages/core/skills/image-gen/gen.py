#!/usr/bin/env python3
"""直连生图接口（默认 https://sub.lapian.ai）出图 / 改图。

四种用法：
1. 纯文生图（默认）：``gen.py "提示词"``
2. 资产设定图模式：``gen.py "描述" --mode character|scene|prop|product``
3. 参考图反推 + 设定图：``gen.py --ref 图.png --mode character``（不给 --mode 就按反推的资产类型）
4. 图生图（编辑接口）：``gen.py "把外套改成深蓝风衣" --edit 源图.png [--mask 蒙版.png]``

另外 ``--preset <id>`` 用提示词库里的成型模板（见同目录 presets.json），``--list`` 列模板。

依赖：只要 python3（>= 3.9）标准库，不需要 pip 装任何东西。
凭证：环境变量 ``IMAGE_API_KEY``（必填，脚本里没有 key）。
地址：默认 ``https://sub.lapian.ai/v1/images/generations``，可用 ``IMAGE_API_URL`` 整个换掉；
      ``/v1/images/edits`` 与 ``/v1/chat/completions`` 由它推导，也能用 ``IMAGE_EDITS_URL`` /
      ``IMAGE_CHAT_URL`` 单独指。
落盘：默认写到「当前工作目录/images/」，文件名 ``img-<时间戳>-<prompt 前 24 字>.png``；
      ``-o`` 给相对路径也相对当前工作目录。
"""
from __future__ import annotations

import argparse
import base64
import datetime
import json
import os
import re
import struct
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import templates  # noqa: E402

DEFAULT_API_URL = "https://sub.lapian.ai/v1/images/generations"
DEFAULT_MODEL = "gpt-image-2.5-flare"
KEY_ENV = "IMAGE_API_KEY"
# 图生图（--edit）默认追加的保真句：--no-guard 可关掉
EDIT_GUARD = (
    "保留原图结构：构图、视角、人物姿态、五官、发型、其余服饰、背景与版式都保持原样，"
    "只改上面要求的部分。"
)
# 输出目录：当前工作目录下的 images/，不在技能目录里写图。
OUT_SUBDIR = "images"
# 临时性错误才重试；401/403（凭证/权限）与其他 4xx 立即失败。
RETRY_CODES = (408, 409, 425, 429, 500, 502, 503, 504)
GIVE_UP_CODES = (401, 403)
RETRIES = 4


def out_dir() -> str:
    """图片落盘目录：当前工作目录/images（调用时才算，别在 import 期固定）。"""
    return os.path.join(os.getcwd(), OUT_SUBDIR)


def derive(api: str, tail: str) -> str:
    """把出图地址换成同服务的另一个端点：.../v1/images/generations -> .../v1/<tail>。"""
    for suffix in ("/images/generations", "/images/edits"):
        if api.endswith(suffix):
            return api[: -len(suffix)] + tail
    return api.rstrip("/") + tail


def endpoints() -> tuple:
    """出图 / 改图 / 反推三个地址。改图与反推默认由出图地址推导，环境变量可单独覆盖。"""
    api = os.environ.get("IMAGE_API_URL") or DEFAULT_API_URL
    edits = os.environ.get("IMAGE_EDITS_URL") or derive(api, "/images/edits")
    chat = os.environ.get("IMAGE_CHAT_URL") or derive(api, "/chat/completions")
    return api, edits, chat


def api_key() -> str:
    """读 IMAGE_API_KEY；没配就把「去哪配」说清楚，不静默失败。"""
    key = (os.environ.get(KEY_ENV) or "").strip()
    if key:
        return key
    print(
        "没有配置环境变量 %s，生图接口无法鉴权。\n"
        "\n"
        "在 shell 配置里加一行（zsh 是 ~/.zshrc，bash 是 ~/.bashrc）：\n"
        "    export %s=sk-...\n"
        "\n"
        "然后新开一个终端，或 `source ~/.zshrc`，再跑同一条命令。\n"
        "key 找用户要；不要写进脚本、提交进仓库，也不要贴进回复里。\n"
        "换接口地址用 IMAGE_API_URL（默认 %s）。" % (KEY_ENV, KEY_ENV, DEFAULT_API_URL),
        file=sys.stderr,
    )
    raise SystemExit(3)


def call_api(url: str, payload: dict, key: str, retries: int = RETRIES, timeout: int = 300):
    """POST JSON，最多 4 次指数退避重试（2/4/8/16 秒）。

    返回 ``(body, None)`` 或 ``(None, (kind, message))``；kind 取
    ``auth``（401/403，不重试）/ ``fatal``（其他不该重试的错误）/ ``retry``（重试用尽）。
    """
    data = json.dumps(payload).encode()
    last = ""
    for attempt in range(retries):
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Authorization": "Bearer %s" % key, "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.load(resp), None
        except urllib.error.HTTPError as error:
            text = error.read().decode("utf-8", "replace")[:300]
            last = "HTTP %s: %s" % (error.code, text)
            if error.code in GIVE_UP_CODES:
                return None, ("auth", last)
            if error.code not in RETRY_CODES:
                return None, ("fatal", last)
        except Exception as error:  # noqa: BLE001  超时 / 断连，当可重试
            last = "%s: %s" % (type(error).__name__, error)
        if attempt < retries - 1:
            time.sleep(2 ** attempt)
    return None, ("retry", last)


def report_api_error(action: str, err, retries: int = RETRIES) -> None:
    kind, msg = err
    if kind == "auth":
        print("%s凭证无效或没有权限（%s）。检查 %s 和模型名。" % (action, msg, KEY_ENV), file=sys.stderr)
    elif kind == "fatal":
        print("%s接口报错：%s" % (action, msg), file=sys.stderr)
    else:
        print("%s失败，重试 %d 次仍未成功：%s" % (action, retries, msg), file=sys.stderr)


def pick_image(body: dict):
    """从响应里取图片字节：优先 b64_json，其次 data[0].url。取不到返回 None。"""
    items = body.get("data") or []
    if not items:
        print("接口返回里没有图片：%s" % json.dumps(body)[:200], file=sys.stderr)
        return None
    encoded = items[0].get("b64_json")
    if encoded:
        return base64.b64decode(encoded)
    if items[0].get("url"):
        with urllib.request.urlopen(items[0]["url"], timeout=300) as resp:
            return resp.read()
    print("接口返回里既没有 b64_json 也没有 url", file=sys.stderr)
    return None


def generate_image(prompt: str, model: str, api: str, key: str):
    """调 /v1/images/generations，返回图片字节；失败返回 None（错误已打到 stderr）。"""
    body, err = call_api(
        api,
        {"model": model, "prompt": prompt, "n": 1, "response_format": "b64_json"},
        key,
    )
    if body is None:
        report_api_error("生图", err)
        return None
    return pick_image(body)


def slug(text: str, limit: int = 24) -> str:
    s = re.sub(r"[^\w\u4e00-\u9fff]+", "-", text or "").strip("-")
    return s[:limit] or "image"


def default_name(hint: str) -> str:
    """默认文件名：img-<时间戳>-<prompt 前 24 字>.png，落在当前工作目录的 images/ 下。"""
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    return os.path.join(out_dir(), "img-%s-%s.png" % (stamp, slug(hint)))


def resolve_out(out: str, hint: str) -> str:
    """-o 给相对路径就相对当前工作目录；不给就 images/img-<时间戳>-<slug>.png。"""
    if not out:
        return default_name(hint)
    return os.path.abspath(out)


def mime_of(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}.get(ext, "image/png")


def data_url(path: str) -> str:
    """本地图片 -> "data:image/png;base64,..."（图生图的 images[]/mask 用）。"""
    with open(path, "rb") as handle:
        return "data:%s;base64,%s" % (mime_of(path), base64.b64encode(handle.read()).decode())


def png_size(path: str):
    """读 PNG 头拿宽高（形如 "1672x941"）；不是 PNG 就返回 None。"""
    try:
        with open(path, "rb") as handle:
            head = handle.read(24)
        if head[:8] != b"\x89PNG\r\n\x1a\n":
            return None
        width, height = struct.unpack(">II", head[16:24])
        return "%dx%d" % (width, height)
    except Exception:  # noqa: BLE001
        return None


def reverse_reference(path: str, locked_type=None, model: str = templates.REVERSE_MODEL):
    """把参考图直连丢给视觉模型（/v1/chat/completions），反推出外观描述。"""
    if not os.path.isfile(path):
        print("参考图不存在：%s" % path, file=sys.stderr)
        return None, "参考图不存在"
    key = api_key()
    with open(path, "rb") as handle:
        b64 = base64.b64encode(handle.read()).decode()

    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": templates.REVERSE_SYSTEM},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": templates.reverse_instruction(locked_type)},
                    {
                        "type": "image_url",
                        "image_url": {"url": "data:%s;base64,%s" % (mime_of(path), b64)},
                    },
                ],
            },
        ],
        "max_tokens": 1200,
    }

    _api, _edits, chat = endpoints()
    body, err = call_api(chat, payload, key)
    if body is None:
        report_api_error("反推", err)
        return None, err[1][:300]

    try:
        text = (body["choices"][0]["message"]["content"] or "").strip()
    except (KeyError, IndexError, TypeError):
        print("反推返回结构不对：%s" % json.dumps(body)[:300], file=sys.stderr)
        return None, "反推返回结构不对"

    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        print("反推返回不是 JSON：%s" % text[:300], file=sys.stderr)
        return None, "反推返回不是 JSON"
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError as error:
        print("反推 JSON 解析失败：%s\n%s\n" % (error, text[:300]), file=sys.stderr)
        return None, "JSON 解析失败"

    kind = str(data.get("asset_type") or "").strip().lower()
    if kind not in templates.MODE_CHOICES:
        kind = locked_type or "prop"
    out = {
        "asset_type": kind,
        "asset_name": (data.get("asset_name") or "").strip(),
        "description": (data.get("description") or "").strip(),
        "style_hint": (data.get("style_hint") or "").strip(),
        "model": model,
    }
    if not out["description"]:
        print("反推结果里没有 description：%s" % text[:300], file=sys.stderr)
        return None, "反推缺 description"
    return out, None


def run_edit_cli(a, api: str, edits: str) -> int:
    """--edit：把源图/蒙版直连传给 /v1/images/edits，按指令改图。不走模板也不反推。"""
    if not a.prompt:
        print('--edit 需要一段指令，例如：gen.py "把外套改成深蓝色风衣" --edit 源图.png', file=sys.stderr)
        return 2
    if a.ref:
        print("--edit 和 --ref 是两条路：--edit 直接喂原图像素，--ref 是先反推再重画", file=sys.stderr)
        return 2
    if a.preset or a.mode:
        print("--edit 不吃 --mode / --preset（编辑直接用指令，不叠模板）；把要改的写成 prompt 即可", file=sys.stderr)
        return 2
    if not os.path.isfile(a.edit):
        print("源图不存在：%s" % a.edit, file=sys.stderr)
        return 5
    if a.mask and not os.path.isfile(a.mask):
        print("蒙版不存在：%s" % a.mask, file=sys.stderr)
        return 5
    if a.aspect:
        print(
            "提示：编辑输出尺寸跟源图走，--aspect 在编辑模式下无效（源图 %s）" % (png_size(a.edit) or "未知"),
            file=sys.stderr,
        )

    instruction = a.prompt.strip()
    prompt = instruction if a.no_guard else "%s\n\n%s" % (instruction, EDIT_GUARD)
    source_url = data_url(a.edit)

    payload = {
        "model": a.model,
        "prompt": prompt,
        "n": 1,
        "response_format": "b64_json",
        "images": [{"image_url": source_url}],
    }
    if a.mask:
        payload["mask"] = {"image_url": data_url(a.mask)}

    if a.dry_run:
        shown = {k: v for k, v in payload.items() if k not in ("images", "mask")}
        shown["images"] = [{"image_url": "data:%s;base64,<%d 字符>" % (mime_of(a.edit), len(source_url))}]
        if a.mask:
            shown["mask"] = {
                "image_url": "data:%s;base64,<%d 字符>"
                % (mime_of(a.mask), len(payload["mask"]["image_url"]))
            }
        print("POST %s" % edits)
        print(json.dumps(shown, ensure_ascii=False, indent=2))
        print("source: %s (%s)" % (a.edit, png_size(a.edit) or "?"))
        if a.mask:
            print("mask:   %s (%s)" % (a.mask, png_size(a.mask) or "?"))
        return 0

    body, err = call_api(edits, payload, api_key(), timeout=600)
    if body is None:
        report_api_error("改图", err)
        return 1
    raw = pick_image(body)
    if raw is None:
        return 1

    name = resolve_out(a.out, instruction)
    os.makedirs(os.path.dirname(name) or ".", exist_ok=True)
    with open(name, "wb") as handle:
        handle.write(raw)

    meta = {
        "file": name,
        "bytes": len(raw),
        "size": png_size(name),
        "model": a.model,
        "endpoint": edits,
        "edit": {
            "source": os.path.abspath(a.edit),
            "source_size": png_size(a.edit),
            "mask": os.path.abspath(a.mask) if a.mask else None,
            "instruction": instruction,
            "guard": not a.no_guard,
        },
        "prompt": a.prompt,
        "rendered_prompt": prompt,
    }
    if a.json:
        print(json.dumps(meta, ensure_ascii=False))
    else:
        print(name)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="直连生图接口出图（可带资产设定图模式 / 参考图反推 / 图生图编辑）"
    )
    parser.add_argument(
        "prompt", nargs="?", default=None,
        help="提示词或资产描述；配合 --preset 时用来填 {{占位符}}",
    )
    parser.add_argument("-m", "--model", default=DEFAULT_MODEL)
    parser.add_argument("-ar", "--aspect", default=None)
    parser.add_argument("-o", "--out", default=None, help="输出路径；相对路径相对当前工作目录")
    parser.add_argument(
        "--mode", default=None,
        help="资产设定图模式：character（角色四视图）/ scene（场景设定图）/ prop（道具三视图）/ "
        "product（产品多角度）/ auto（按话术自动判断）；不给就是纯文生图",
    )
    parser.add_argument("-r", "--ref", default=None, help="参考图路径：先反推主体外观，再按 --mode 拼设定图")
    parser.add_argument(
        "--edit", default=None, metavar="源图",
        help="图生图：走 /v1/images/edits，保留原图结构、按 prompt 指令局部修改",
    )
    parser.add_argument(
        "--mask", default=None, metavar="蒙版",
        help="配合 --edit：PNG 蒙版，透明/白色区域才是允许改动的范围（实测不锁像素）",
    )
    parser.add_argument(
        "--no-guard", action="store_true", help="--edit 时不追加「保留原图结构」那句保真句"
    )
    parser.add_argument("--style", default=None, help="画风提示（写进模板顶部「描述：…」，默认不写）")
    parser.add_argument("--preset", default=None, help="用提示词库里的成型模板（--list 查看 id）")
    parser.add_argument(
        "--set", action="append", default=[], metavar="键=值",
        help="填 --preset 模板里的 {{占位符}}，可重复",
    )
    parser.add_argument("--list", action="store_true", help="列出模式和提示词预设")
    parser.add_argument(
        "--guide", nargs="?", const="all", default=None,
        help="打印叙事式 description 写法（可指定 character/scene/prop/product）",
    )
    parser.add_argument("--dry-run", action="store_true", help="只打印最终 prompt，不调接口不出图")
    parser.add_argument("--json", action="store_true")
    a = parser.parse_args()

    if a.list:
        print("可用模式（--mode）：")
        for mode in templates.MODE_CHOICES:
            print(f"  {mode:<10} {templates.MODE_LABELS[mode]}")
        print("  auto       按话术自动判断上面四种")
        print()
        print(templates.list_presets_text())
        return 0

    if a.guide:
        mode = None if a.guide == "all" else templates.normalize_mode(a.guide)
        print(templates.description_guide(mode))
        return 0

    if not a.prompt and not a.preset and not a.ref and not a.edit:
        parser.error("缺少提示词：给一段 prompt，再用 --mode / --preset / --ref / --edit，或 --list / --guide")

    api, edits, _chat = endpoints()

    # ---- 0. 图生图（走编辑接口，不走模板/反推）-------------------------------
    # key 在真要发请求时才读：--dry-run / --list / --guide 不配 key 也能跑。
    if a.edit:
        return run_edit_cli(a, api, edits)

    # ---- 1. 模式与模板 -----------------------------------------------------
    mode = templates.normalize_mode(a.mode)
    if a.mode and not mode and a.mode.strip().lower() != "auto":
        print("未知模式 %r，可用：%s / auto" % (a.mode, "、".join(templates.MODE_CHOICES)), file=sys.stderr)
        return 2
    auto_mode = bool(a.mode and a.mode.strip().lower() == "auto")

    preset = None
    base = a.prompt or ""
    if a.preset:
        preset = templates.find_preset(a.preset)
        if preset is None:
            print("没有这个预设：%s（用 --list 看可用 id）" % a.preset, file=sys.stderr)
            return 2
        values = {}
        for item in a.set:
            if "=" not in item:
                print("--set 要写成 键=值：%r" % item, file=sys.stderr)
                return 2
            k, v = item.split("=", 1)
            values[k] = v
        base = templates.fill_placeholders(preset["prompt"], values, inline=a.prompt or None)
        if not mode and preset.get("mode"):
            mode = preset["mode"]
        # 只给 --preset 而不给 prompt / --set / --ref：原样打印模板，让调用方先改再发
        if not a.prompt and not a.set and not a.ref:
            print(base)
            return 0

    # ---- 2. 参考图反推 -----------------------------------------------------
    reverse_info = None
    style_hint = a.style or ""
    if a.ref:
        reverse_info, _err = reverse_reference(a.ref, mode)
        if reverse_info is None:
            return 5
        if auto_mode or not mode:
            mode = reverse_info["asset_type"]
        base = reverse_info["description"]
        if a.prompt:
            base = "%s\n\n补充要求：%s" % (base, a.prompt.strip())
        if not style_hint:
            style_hint = reverse_info["style_hint"]

    if auto_mode and not a.ref:
        mode = templates.detect_mode(a.prompt or "") or None

    # ---- 3. 拼 prompt ------------------------------------------------------
    prompt = templates.build_mode_prompt(mode, base, style_hint) if mode else base
    aspect = a.aspect or (templates.MODE_DEFAULT_ASPECT.get(mode) if mode else None)
    if aspect:
        prompt = "%s\n\nAspect ratio: %s" % (prompt, aspect)

    if a.dry_run:
        print(prompt)
        return 0

    # ---- 4. 出图 ----------------------------------------------------------
    raw = generate_image(prompt, a.model, api, api_key())
    if raw is None:
        return 1

    hint = a.prompt or (preset or {}).get("title") or (reverse_info or {}).get("description") or ""
    name = resolve_out(a.out, hint)
    os.makedirs(os.path.dirname(name) or ".", exist_ok=True)
    with open(name, "wb") as handle:
        handle.write(raw)

    meta = {
        "file": name,
        "bytes": len(raw),
        "size": png_size(name),
        "model": a.model,
        "aspect": aspect,
        "mode": mode,
        "preset": a.preset,
        "ref": a.ref,
        "prompt": a.prompt,
        "rendered_prompt": prompt,
    }
    if reverse_info:
        meta["reverse"] = reverse_info
    if a.json:
        print(json.dumps(meta, ensure_ascii=False))
    else:
        print(name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
