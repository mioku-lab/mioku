---
title: 资源包
description: 人格卡和表情包的格式、源仓库以及在 WebUI 中浏览下载的方法。
---

# 资源包

人格卡和表情包通过独立的资源包分发，包括提示词、样式、情绪示例、表情图片和可选的参考音频

Mioku目前有两个官方资源库：

- [persona-packs](https://github.com/mioku-lab/persona-packs)：人格卡
- [sticker-packs](https://github.com/mioku-lab/sticker-packs)：表情包

## 在 WebUI 中使用

打开 WebUI 的「资源包」页面，可以看到当前源仓库里的资源包，按人格卡或表情包筛选，也可以搜索标题、标签和来源。

下载会把 `.mioku-pack` 校验后解压到：

```text
data/chat/packs/<sourceId>/<kind>/<name>/<version>/
```

人格卡还会把其中的人格、说话风格和情绪参考同步到 AI 设置的主题包，并在下载后自动选中最近下载的那一张。表情包会同步到 `data/chat/meme/<角色>/`，下载后会自动出现在 AI 设置的「表情包」候选中，并按文件夹（资源包）勾选启用；下载的表情默认可用，也可以自己导入表情图片或新建文件夹。

资源包页面会在索引里检测到新版本时显示更新按钮。点击更新会下载新版本、替换旧版本，并保留该资源包原有的启用/停用状态。资源包内多张表情共享同一个文件夹，勾选一次即启用整个资源包。

资源包源可以在「源仓库」里管理。每个源支持填写：

- 名称：只用于界面显示。
- 仓库地址：例如 `https://github.com/owner/repo`。
- 索引地址：索引 JSON 的 HTTP(S) 地址。填写 GitHub 仓库且留空时，会使用 `releases/latest/download/index.json`。
- 下载代理：可选，例如 `https://gh-proxy.com/`。代理只用于 `github.com` 和 `raw.githubusercontent.com`，失败时会回退到直连。

## 仓库结构

两个仓库使用相同的顶层结构：

```text
packs/<name>/
  pack.json
  avatar.png
  LICENSE
  content/
```

人格卡的 `content/`：

```text
content/
  persona.md
  style.json
  emotions.json      # 可选
  voice/             # 可选，预留 TTS 参考音频
```

表情包的 `content/`：

```text
content/
  stickers.json
  images/<character>/1.png
  images/<character>/1.json
  images/<character>/2.gif
  images/<character>/2.json
```

一个资源包可以包含多张表情。每张表情图片用数字命名，并在同目录放一个同名的 `<数字>.json` 携带元数据；没有元数据时 JSON 可以写空对象 `{}`，聊天侧会使用表情名称（`label` 或图片文件名）作为搜索词。

头像用于 WebUI 列表展示，使用透明背景的大头照，建议 256×256 的方形 PNG；不要使用带背景的封面大图。资源包列表只展示头像、标题和简短描述，详细内容在下载后读取。

`pack.json` 的 `id` 必须与目录名一致，只使用小写字母、数字和连字符。例如：

```json
{
  "schemaVersion": 1,
  "id": "example",
  "kind": "persona",
  "version": "1.0.0",
  "title": "小满",
  "description": "一个爱凑热闹、说话直接的群聊搭子。",
  "avatar": "avatar.png",
  "tags": ["日常", "示例"],
  "license": "MIT",
  "compatibility": { "minChatVersion": "3.7.0" },
  "content": {
    "persona": "content/persona.md",
    "style": "content/style.json",
    "emotions": "content/emotions.json"
  }
}
```

`kind` 只能是 `persona` 或 `sticker`。`version` 使用 semver，是资源包自己的版本，和仓库的 `package.json` 版本不是同一个东西。

表情包通过 `content/stickers.json` 描述角色和表情：

```json
{
  "characters": [{ "id": "xiaoman", "name": "小满" }],
  "stickers": [
    {
      "id": "1",
      "character": "xiaoman",
      "file": "content/images/xiaoman/1.png"
    },
    {
      "id": "2",
      "character": "xiaoman",
      "file": "content/images/xiaoman/2.gif"
    }
  ]
}
```

`id` 必须是数字，并且与图片文件名一致。`label` 可选，作为没有元数据时的备用名称；`metadata` 可选，用于指定 `<数字>.json` 的路径，默认取图片同目录的同名 JSON。

`<数字>.json` 的字段：

```json
{
  "category": "happy",
  "emotions": ["happy", "amused"],
  "description": "卡通角色开心地挥手",
  "overlay_text": "好耶",
  "tags": ["挥手", "开心"],
  "scenes": ["你终于来了", "太好了"]
}
```

- `category`：表情分类。
- `emotions`：情绪标签数组。
- `description`：表情画面和含义的简短描述。
- `overlay_text`：图上文字。
- `tags`：检索关键词数组。
- `scenes`：适合使用的对话场景数组。

聊天侧的选择和搜索会使用这些字段：安装了 vector 向量模型时使用向量模糊搜索；没有安装或模型未就绪时，使用精确字符匹配。WebUI 安装时会保留数字 ID 作为文件名，并保留同名 `<数字>.json`；搜索优先使用元数据，没有元数据时才使用表情名称（`label` 或文件名）。

在 OneBot v11（NapCat 等）和 ICQQ 上，表情会以 QQ 动画表情小图发送（OneBot 使用 `sub_type: 1` 和 `[动画表情]` 摘要，ICQQ 使用 `asface`）；其他适配器或平台不支持时自动回退为普通图片。

在 AI 设置的「表情包」页可以开启「回复后自动补表情」，调整触发概率、会话冷却、延迟发送、最短回复字数和意图门控；LLM 也可以调用 `search_stickers`、`send_sticker`、`send_face` 工具主动发送。自动补发的表情会作为已发送消息记入群聊上下文，后续对话中 AI 能知道自己发过哪张。

### TTS 参考音频

人格卡可以带参考音频

```json
{
  "content": {
    "persona": "content/persona.md",
    "tts": {
      "default": "ja-normal",
      "references": [
        {
          "id": "ja-normal",
          "label": "日语日常",
          "file": "content/voice/ja-normal.mp3",
          "prompt": "content/voice/ja-normal.txt",
          "promptLang": "ja"
        }
      ]
    }
  }
}
```

`prompt` 是与音频内容一致的文字稿，`promptLang` 取 `zh`、`en`、`ja`、`ko`、`yue`。支持 mp3、wav、ogg、flac、opus、m4a。参考音频来自他人时，要在包内注明来源和许可，不得使用未经授权的真人声音。

自建仓库可以直接复制一个官方仓库的 `scripts/`、`.github/` 和 `package.json`，改掉 `packKind`、仓库地址和资源包内容，再按同样的方式打标签发布。只要最终索引地址能通过 HTTP(S) 访问，WebUI 就能添加它。

## 约束

- 资源包内不能有脚本或可执行文件。允许的类型是 JSON、Markdown、纯文本、常见图片和音频格式；根目录必须有 `LICENSE`。
- `pack.json` 必须声明 `avatar`，它是唯一的列表图片；旧的 `cover` 字段已移除，不再读取。
- 单个包最多 2000 个文件，解压后不超过 128 MiB。
- 包内路径不能指向包外，不能包含符号链接或隐藏文件。
- `id` 在同一个源内唯一；`version` 发布后不要复用。修改包内容后要提升 `pack.json` 的 `version`。
- `content.emotions` 中每个情绪的 `examples` 必须有 5–10 条，全部使用该角色的原话；非中文原台词要翻译成自然中文，不能保留日文假名，也不要用仿写或重复句子补数。
- 资源包不包含模型、API Key、群号、权限、记忆或其他运行时配置。
- 下载时会核对索引里的 SHA-256，并检查压缩包路径、文件类型和体积。

自定义索引需要提供同结构的 `index.json`，并且所有资源包的压缩包必须能从索引中的 HTTP(S) 地址下载。源地址由用户自己配置，WebUI 只负责读取和校验，不会信任资源包里的脚本。
