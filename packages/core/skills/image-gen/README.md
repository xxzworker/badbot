# image-gen 依赖与配置

- Python：`python3` >= 3.9，只用**标准库**（`argparse`/`base64`/`json`/`os`/`re`/`struct`/`time`/`urllib`）。不需要 `pip install`，不用 `requests`。
- 不需要 ssh、不需要本地中转服务：请求直连 HTTPS。
- `curl` 只在手工探测接口时用得上（可选）。
- 凭证：环境变量 `IMAGE_API_KEY`（必填，脚本里不存 key）。没配时 `gen.py` 报错并提示去哪配。

```bash
export IMAGE_API_KEY=sk-...          # 建议写进 ~/.zshrc / ~/.bashrc
python3 gen.py --list               # 能打印模式与预设即环境就绪
```

可选覆盖：

| 变量 | 作用 | 默认 |
|---|---|---|
| `IMAGE_API_URL` | 出图接口 | `https://sub.lapian.ai/v1/images/generations` |
| `IMAGE_EDITS_URL` | 图生图接口 | 由 `IMAGE_API_URL` 推导 `/v1/images/edits` |
| `IMAGE_CHAT_URL` | 参考图反推（视觉模型） | 由 `IMAGE_API_URL` 推导 `/v1/chat/completions` |

输出默认写**当前工作目录**下的 `images/`，文件名 `img-<时间戳>-<prompt 前 24 字>.png`。
