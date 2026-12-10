# BadBot UI design language

Checked against the web UI at commit `11eed321` (2026-11-19). The previous version of this file described
the M2.4 restyle (2026-10-29), when bot-taste was the only style and its values were listed here. Values now
live only in the code this file points to; this file keeps the rules.

## Two styles

The owner picks one in 设置 → 通用 → 界面风格; it is `data-ui-style` on `<html>`.

- **Modern** (现代通讯, the default) takes its details from Telegram (Telegram Web `tweb` and the macOS
  client): a wallpaper behind the chat, white incoming and tinted outgoing bubbles with the time inline, day
  dividers. The layout stays BadBot's own: the chat list, the top bar and the details pane are rounded cards
  floating on the wallpaper, not flush panels. Align bubbles, spacing, icons and colours with Telegram; do not
  flatten the cards to match it. tweb is GPL: take measurements and ideas from it, never code
  (see [CONTRIBUTING.md](../CONTRIBUTING.md#rules)).
- **Classic** (经典工作台) is a calm desktop-workbench look: a light-grey sidebar, a near-white
  canvas, grey bot bubbles on the left, blue user bubbles on the right and a floating identity pill.

## Principles

- The product rules in [AGENTS.md](../AGENTS.md) come first: every word on screen is UI, and the chat shows
  answers and results, not machinery.
- Subtraction: fewer strips, borders, cards and divider lines, not more. When unsure, remove.
- Colours, radii, type sizes, shadows and motion come from tokens in `packages/web/src/styles/tokens.css`, not
  literals. There, `:root` is the modern light palette, `[data-theme="dark"]` and the `prefers-color-scheme`
  block are dark, `[data-ui-style="classic"]` swaps in the classic surfaces and bubbles, and `[data-accent]`
  holds the accent presets. Rules for one style only go in `chat.css` under
  `:root:not([data-ui-style="classic"])` (modern) or in `classic-*.css`. The "legacy aliases" block is not for
  new code.
- Dark mode uses the same token names with dark values.
- Text, and the white label on a filled control, stays at 4.5:1 or better in both themes and every accent
  preset. `styles/tokens.test.ts` audits the palettes and repeats their values, so a colour change in
  `tokens.css` updates that test too.
- On phones, body text and inputs are at least 16px (the `max-width: 768px` block in `tokens.css`) so iOS
  Safari does not zoom into a field.
- Reuse the primitives in `packages/web/src/ui` (`index.ts` lists them: `Button`, `IconButton`, `Field`,
  `TextInput`, `Select`, `Switch`, `Segmented`, the settings rows, `Modal`, `Tooltip`, …) before writing a new
  control.
- Feedback goes through `useToast()`, destructive confirmations through `useConfirm()`. No `window.alert` or
  `window.confirm`.

## Layout and widths

- Check a change at a desktop size (1440×900) and on a phone (390×844).
- Modern: from 926px the chat list and the chat sit side by side, and the list card's right edge drags its
  width; at 925px and below they are separate full pages with exactly one on screen
  (`hooks/usePageLayout.ts`, `styles/layout.css`). `tests/e2e/layout-widths.spec.ts` sweeps 320–1600px.
- Classic keeps its 768px phone breakpoint, and its desktop list collapses to an icon rail.
- The chat header floats centred above the messages in both styles: a top-bar card in modern, an identity
  pill in classic.
- A bot's details open in one floating drawer in both styles (`components/ChatDetailsPane.tsx`), never a
  page that replaces the chat: on desktop it floats over the chat and never narrows the chat column,
  full screen on phones.

## Composer

- In both styles the composer sits straight on the canvas or wallpaper: no docked strip, bar or divider behind
  it. As the text grows, the buttons stay at the bottom.
- Classic keeps the capsule: one rounded box holding attach, text, emoji and send, with long text pushing the
  buttons onto a row under it. Its radius and shadow are `--r-composer` and `--shadow-composer`; changing them
  is a token change.
- Modern follows Telegram, as its other details do: a round attach button, a capsule with the emoji
  button inside its right end, and a round send or mic button, each floating on the wallpaper (the block in
  `chat.css` that starts "Composer, as in Telegram macOS"). Align it with Telegram; do not bring the classic
  capsule back.

M2.4 froze the composer ("preserved in layout, sizes, and colors") while bot-taste was copied across the app,
so that the one-row capsule the owner had just approved would survive the restyle. That freeze is retired. It
protected numbers at one moment: classic's radius has since gone from 22px to 26px, and modern changed the
layout itself. What was approved, a quiet composer on the canvas with no strip around it, is the first rule
above and holds for both styles. The capsule shape is classic's own.

## Accessible names the e2e suite relies on

Search `tests/e2e` before renaming a label, role name or placeholder. The core flows use these:

Chat: main landmark `聊天会话区域`; textbox `消息输入框`; button `发送消息`; search opens with ⌘K / Ctrl+K.
Settings/auth: heading `首次初始化`; labels `管理员昵称`, `登录密码…`, `确认密码`, `密码`; buttons `完成初始化并进入`,
`登录`, `退出登录`, `生成新令牌`, row button `删除`; alert containing `密码不正确`; token placeholder
`请输入新令牌用途描述，例如：GitHub Action 脚本`; generated token text matches `^pbt_[0-9a-f]+$`.
