#!/usr/bin/env python3
"""最小的一张文生图：拼 payload → POST /v1/images/generations → 存 png。

跑：python3 examples/01_single.py

前提：环境变量 IMAGE_API_KEY 已配（见 SKILL.md「配 key」）。

要改的只有下面三个变量：
    MODEL   模型名（gpt-image-2.5-flare 便宜稳定；见 SKILL.md 的模型表）
    PROMPT  提示词
    OUT     输出路径，相对路径相对当前工作目录；默认写 ./images/

请求直连 https://sub.lapian.ai（不走 ssh），传输细节都在 _api.py 里。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _api  # noqa: E402

MODEL = 'gpt-image-2.5-flare'
PROMPT = 'a red apple on a white table, soft studio light, product photo'
OUT = 'images/example-01-single.png'


def main():
    payload = {
        'model': MODEL,
        'prompt': PROMPT,
        'n': 1,
        'response_format': 'b64_json',
    }
    resp = _api.call('/v1/images/generations', payload)
    path, size = _api.save_png(resp, OUT)
    print('%s  %d bytes  model=%s  size=%s' % (path, size, MODEL, resp.get('size')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
