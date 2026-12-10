#!/usr/bin/env python3
"""批量生图：并发跑多条提示词，每条失败自动重试，结果落到 ./images/batch-*.png。

跑：
    python3 examples/02_batch.py                      # 用文件里写死的 PROMPTS，默认并发 5
    python3 examples/02_batch.py --concurrency 6      # 并发数随便开，实测 5 张同时没问题
    python3 examples/02_batch.py --jobs my.json       # 从 JSON 读，形如 [{"name":"a","prompt":"..."}]
    python3 examples/02_batch.py --out-dir /tmp/b     # 换输出目录

前提：环境变量 IMAGE_API_KEY 已配（见 SKILL.md「配 key」）。

要改的变量：
    MODEL     模型名
    PROMPTS   提示词清单（也可以走 --jobs）
    OUT_DIR   输出目录，文件名 batch-<序号>-<name>.png
    CONCURRENCY 默认并发数（--concurrency 可覆盖）

接口一次只出一张（n=1），所以「多张」就是自己并发多调几次，别串行排队。
429/5xx 由 _api.call 退避重试；401/403 立刻停，不会把额度耗在无效 key 上。
"""
import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _api  # noqa: E402

MODEL = 'gpt-image-2.5-flare'
OUT_DIR = os.path.join('images')
CONCURRENCY = 5
PROMPTS = [
    {'name': 'cat', 'prompt': '一只戴消防员头盔的橘猫，扁平插画风格，浅色背景'},
    {'name': 'teapot', 'prompt': 'a matte black cast-iron teapot on a gray table, studio photo'},
    {'name': 'street', 'prompt': 'empty rainy cyberpunk street at night, neon signs, concept art'},
    {'name': 'poster', 'prompt': '极简海报，一颗发光的蓝色星球，深色背景，无文字'},
    {'name': 'robot', 'prompt': 'a small friendly robot toy, white and orange, product shot on light gray'},
]


def slug(text, limit=20):
    return re.sub(r'[^\w\u4e00-\u9fff]+', '-', text).strip('-')[:limit] or 'image'


def one(job, idx, out_dir, tries=2):
    """生成一张。_api.call 内部已经对 429/5xx 退避重试；这里再兜一次整单失败。"""
    label = job.get('name') or slug(job['prompt'])
    out = os.path.join(out_dir, 'batch-%02d-%s.png' % (idx, slug(label)))
    payload = {'model': MODEL, 'prompt': job['prompt'], 'n': 1, 'response_format': 'b64_json'}
    last = None
    for attempt in range(tries):
        try:
            resp = _api.call('/v1/images/generations', payload)
            path, size = _api.save_png(resp, out)
            return {'ok': True, 'file': path, 'bytes': size, 'label': label,
                    'size': resp.get('size'), 'attempts': attempt + 1}
        except _api.ApiError as e:
            last = e
            if e.code in _api.GIVE_UP_CODES or not e.retryable:
                break
            time.sleep(2 + attempt * 2)
        except Exception as e:  # 断网、写盘失败之类
            last = e
            time.sleep(2)
    return {'ok': False, 'label': label, 'error': str(last)[:200]}


def main():
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument('--jobs', default=None, help='JSON 文件：[{"name":"..","prompt":".."}]')
    ap.add_argument('--concurrency', type=int, default=CONCURRENCY, help='并发数，默认 %d' % CONCURRENCY)
    ap.add_argument('--model', default=MODEL)
    ap.add_argument('--out-dir', default=OUT_DIR, help='输出目录，默认 ./images')
    a = ap.parse_args()
    MODEL = a.model
    out_dir = os.path.abspath(a.out_dir)
    jobs = json.load(open(a.jobs, encoding='utf-8')) if a.jobs else PROMPTS
    os.makedirs(out_dir, exist_ok=True)
    print('共 %d 张，并发 %d，模型 %s，输出 %s' % (len(jobs), a.concurrency, MODEL, out_dir))

    started = time.time()
    done, failed = [], []
    with ThreadPoolExecutor(max_workers=max(1, a.concurrency)) as pool:
        futures = {pool.submit(one, job, i + 1, out_dir): job for i, job in enumerate(jobs)}
        for fut in as_completed(futures):
            r = fut.result()
            if r['ok']:
                done.append(r)
                print('  ok  %-12s %s  %d bytes' % (r['label'], os.path.basename(r['file']), r['bytes']))
            else:
                failed.append(r)
                print('  FAIL %-12s %s' % (r['label'], r['error']), file=sys.stderr)

    print('成功 %d / %d，失败 %d，用时 %.1f 秒' % (len(done), len(jobs), len(failed), time.time() - started))
    return 0 if not failed else 1


if __name__ == '__main__':
    sys.exit(main())
