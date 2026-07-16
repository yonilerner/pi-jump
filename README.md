# pi-jump

A focused transcript navigator for [Pi](https://github.com/earendil-works/pi) with cmux scrollback integration.

`pi-jump` shows user prompts and final assistant responses in a compact, newest-first overlay. Selecting an entry jumps to the corresponding message in the original terminal scrollback.

## Requirements

- Pi
- macOS
- [cmux](https://github.com/manaflow-ai/cmux)
- Optional: [pi-vim](https://github.com/evaera/pi-vim) for the `Space j` binding

The navigator can open outside cmux, but jumping requires a cmux terminal with `CMUX_SURFACE_ID` set.

## Installation

Install directly from GitHub:

```bash
pi install git:github.com/evaera/pi-jump
```

For local development, install the project directory instead:

```bash
pi install /path/to/pi-jump
```

Run `/reload` after changing an existing installation.

## Usage

```text
/jump               Open the transcript jump navigator
Space j             Open it from pi-vim Normal mode
```

Inside the navigator:

```text
Up/Down or j/k      Move between prompts and responses
Page Up/Page Down   Move by page
Enter               Close and jump to the selected message
Escape              Close without jumping
```

The list is ordered newest to oldest. Assistant messages containing tool calls are omitted.

## How jumping works

After the overlay closes, the extension:

1. Reads the active surface with `cmux read-screen --scrollback`.
2. Matches session messages against their rendered scrollback text.
3. Extracts an exact rendered line for the selected message.
4. Runs Ghostty's `search:<text>` action through cmux's AppleScript interface.
5. Selects the preceding search result to move the viewport.
6. Closes the search interface while preserving the viewport position.

Jumping is best effort because rendered Markdown can differ from raw session text. Very short, duplicated, or heavily formatted messages may not resolve to the intended occurrence.

## pi-vim integration

`Space j` is installed by wrapping pi-vim's configured editor through Pi's public `getEditorComponent()` and `setEditorComponent()` APIs. The extension does not modify pi-vim.

pi-vim's which-key panel cannot currently be extended through its public configuration, so it does not list `Space j`.

## Development

```bash
npm install
npm run check
npm pack --dry-run
```

The extension uses only Pi's public extension API and cmux's public command and AppleScript interfaces.

## License

MIT
