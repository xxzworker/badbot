#!/usr/bin/env python3
"""图生图：源图 base64 → POST /v1/images/edits（images[]）→ 存 png。

跑：
    python3 examples/03_edit.py                     # 用下面的 SRC / INSTRUCTION
    python3 examples/03_edit.py 源图.png "把外套改成深蓝色风衣"

前提：环境变量 IMAGE_API_KEY 已配（见 SKILL.md「配 key」）。

要改的变量：
    MODEL       模型名（gpt-image-* 全能跑 edits）
    SRC         源图路径（本地，脚本自己 base64）
    INSTRUCTION 改图指令：只写要改的地方，把「背景保持纯白不变」这类边界也写进去更稳
    MASK        可选蒙版路径，None 就是不用（实测蒙版不做像素级锁定，指令里说清位置更靠谱）
    OUT         输出路径，相对路径相对当前工作目录

请求体形态（multipart 也支持，JSON 更好拼）：
    {"model": "...", "prompt": "...", "n": 1, "response_format": "b64_json",
     "images": [{"image_url": "data:image/png;base64,..."}],
     "mask": {"image_url": "data:image/png;base64,..."}}   # mask 可选
注意 images 里必须是对象数组，直接塞 data URL 字符串会 400 invalid_type。
请求直连 https://sub.lapian.ai（不走 ssh）；429/5xx 退避重试，401/403 不重试。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _api  # noqa: E402

MODEL = 'gpt-image-2.5-flare'
SRC = 'images/img-character.png'
INSTRUCTION = '把角色外套改成深蓝色风衣，背景保持纯白 #FFFFFF 不变，其余一切保持原样'
MASK = None
OUT = 'images/edit-example-03.png'


def main():
    if len(sys.argv) >= 3:
        src, instruction = sys.argv[1], sys.argv[2]
    else:
        src, instruction = SRC, INSTRUCTION
    if not os.path.isfile(src):
        print('源图不存在：%s' % src, file=sys.stderr)
        return 2

    payload = {
        'model': MODEL,
        'prompt': instruction,
        'n': 1,
        'response_format': 'b64_json',
        'images': [{'image_url': _api.data_url(src)}],
    }
    if MASK:
        payload['mask'] = {'image_url': _api.data_url(MASK)}

    resp = _api.call(_api.edits_url(), payload, timeout=600)
    path, size = _api.save_png(resp, OUT)
    print('%s  %d bytes  model=%s' % (path, size, MODEL))
    print('源图：%s' % src)
    print('指令：%s' % instruction)
    print('返回尺寸：%s' % resp.get('size'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
