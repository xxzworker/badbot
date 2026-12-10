"""图片接口的最小传输层（examples 共用，别当库用，抄走就行）。

接口是直连 HTTPS（默认 https://sub.lapian.ai），不需要 ssh，也不依赖第三方库：
只用标准库 urllib。

要配的环境变量：
    IMAGE_API_KEY      必填。Bearer token；没配这里会直接报错，不会静默失败。
    IMAGE_API_URL      出图地址，默认 https://sub.lapian.ai/v1/images/generations。
    IMAGE_EDITS_URL    改图地址，默认由 IMAGE_API_URL 推出 .../v1/images/edits。
    IMAGE_CHAT_URL     反推（视觉模型）地址，默认 .../v1/chat/completions。

公开的东西只有四个：
    call(path_or_url, payload)   -> dict  POST 一次，429/5xx 自动退避重试，401/403 立刻抛
    url_of(path)                 -> str   把 '/v1/images/edits' 拼到服务根地址上
    edits_url()                  -> str   改图地址（吃 IMAGE_EDITS_URL 覆盖）
    data_url(path)               -> str   "data:image/png;base64,..."
    save_png(b64_or_resp, path)  -> (path, bytes)
"""
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_API_URL = 'https://sub.lapian.ai/v1/images/generations'
KEY_ENV = 'IMAGE_API_KEY'
RETRY_CODES = (408, 409, 425, 429, 500, 502, 503, 504)
GIVE_UP_CODES = (401, 403)  # 不重试：key 不对 / 没权限，重试只是浪费额度


class ApiError(RuntimeError):
    def __init__(self, code, message, retryable):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


def key():
    value = (os.environ.get(KEY_ENV) or '').strip()
    if not value:
        raise ApiError(
            0,
            '没有配置环境变量 %s。在 ~/.zshrc 里加一行 export %s=sk-... ，'
            '新开终端或 source 一下再跑。' % (KEY_ENV, KEY_ENV),
            False,
        )
    return value


def base_url():
    """服务根地址：从 IMAGE_API_URL 去掉 /images/generations 和 /v1，得到 https://host。"""
    api = os.environ.get('IMAGE_API_URL') or DEFAULT_API_URL
    for suffix in ('/images/generations', '/images/edits'):
        if api.endswith(suffix):
            api = api[: -len(suffix)]
            break
    if api.endswith('/v1'):
        api = api[: -len('/v1')]
    return api.rstrip('/')


def url_of(path):
    """'/v1/images/edits' -> 'https://host/v1/images/edits'。"""
    return base_url() + path


def edits_url():
    """改图地址：IMAGE_EDITS_URL 优先，否则由 base 推导 /v1/images/edits。"""
    return os.environ.get('IMAGE_EDITS_URL') or url_of('/v1/images/edits')


def call(path_or_url, payload=None, tries=4, timeout=600):
    """POST 一次（payload=None 时发 GET）。429/5xx/断连退避重试 2/4/8 秒，401/403 立刻抛。"""
    url = path_or_url if path_or_url.startswith('http') else url_of(path_or_url)
    body = json.dumps(payload).encode() if payload is not None else None
    headers = {'Authorization': 'Bearer ' + key(), 'Content-Type': 'application/json'}
    last = ''
    for attempt in range(tries):
        req = urllib.request.Request(url, data=body, headers=headers,
                                     method='POST' if body else 'GET')
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            text = e.read().decode('utf-8', 'replace')[:400]
            last = 'HTTP %s %s' % (e.code, text)
            if e.code in GIVE_UP_CODES:
                raise ApiError(e.code, last, False)
            if e.code not in RETRY_CODES:
                raise ApiError(e.code, last, False)
        except ApiError:
            raise
        except Exception as e:  # 超时 / 断连，当可重试
            last = '%s: %s' % (type(e).__name__, e)
        if attempt < tries - 1:
            time.sleep(2 ** attempt)
    raise ApiError(0, '重试 %d 次仍失败：%s' % (tries, last), True)


def data_url(path):
    ext = os.path.splitext(path)[1].lower()
    mime = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'}.get(ext, 'image/png')
    with open(path, 'rb') as f:
        return 'data:%s;base64,%s' % (mime, base64.b64encode(f.read()).decode())


def save_png(obj, path):
    """obj 可以是 b64 字符串，也可以是整个响应 dict（取 data[0].b64_json）。"""
    b64 = obj['data'][0]['b64_json'] if isinstance(obj, dict) else obj
    os.makedirs(os.path.dirname(os.path.abspath(path)) or '.', exist_ok=True)
    blob = base64.b64decode(b64)
    with open(path, 'wb') as f:
        f.write(blob)
    return path, len(blob)


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'ping':
        try:
            print('models OK' if call('/v1/models', tries=1).get('data') else 'no data')
        except ApiError as e:
            print('失败：', e.code, e.message[:200])
    else:
        print(__doc__)
