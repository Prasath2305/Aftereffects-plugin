# FestCut: beat-synced edits for After Effects

FestCut is a CEP panel for After Effects 2019 or newer. It builds fast, beat-cut recap edits like `Video-79922.mp4`: cuts on the beat, whip and zoom transitions, flashes, shake on the big hits, speed ramps and a color grade. There's no DLL and nothing to compile. The panel is HTML/JS, and the After Effects side is an ExtendScript file.

## Install (on the PC with After Effects)

1. Copy the whole `FestCut` folder to that PC.
2. Double-click `install/install.bat`. It allows unsigned panels (a registry setting) and copies the panel to `%APPDATA%\Adobe\CEP\extensions\FestCut`.
3. Restart After Effects and open **Window > Extensions > FestCut**.

If you change any file, run `install.bat` again and close and reopen the panel.

## Use it

**Auto edit**
1. **Music:** choose a file, or select the audio file in the Project panel and click "Use selected". You'll see the beat strip and the BPM. Gold ticks are the hardest hits.
2. **Clips:** select your clips in the Project panel, or switch to "Folder" and pick the folder.
3. Set the rhythm and the transition mix, then click **Build edit**. You get a new comp in the `FestCut` folder with beat markers on the music layer.
4. Don't like the shuffle? Change the **Seed** and build again. The same seed always gives the same edit.

**Toolkit** (works on the open comp)
- **Add beat markers:** select the music layer in the timeline first.
- **Cut selected clips to beats:** select the clip layers in the order you want them. Cutting starts at the playhead.
- **Whip / Zoom / Flash / Shake / Impact:** each one is added as an adjustment layer at the playhead.
- **Speed ramp:** slow-mo into a rush toward the next cut. The layer needs spare footage after its out point.
- **Add grade:** adds vibrance, contrast, glow and a vignette.

Everything goes in as normal layers and keyframes, so you can tweak it by hand. Each button is a single undo step.

## Claude picks the shots (uses your Claude subscription)

Tick **Let Claude pick the best moments** in section 2. For each clip, the panel makes a 6-frame strip and runs the **Claude Code CLI** (`claude -p`) on this PC. Claude rates each clip: how exciting it is, its best moments and its bad (blurry or dark) moments. The planner then puts the exciting clips on the loud parts of the song, starts each shot near a best moment, and drops the weakest clips.

This runs through the Claude account logged in to Claude Code, so a Pro or Max subscription works and you don't need an API key. The panel removes `ANTHROPIC_API_KEY` before calling the CLI, so it never bills an API key by mistake.

One-time setup on the PC with After Effects:
1. Install Claude Code (`npm install -g @anthropic-ai/claude-code`, or the installer from claude.com/code).
2. Open a terminal, run `claude` and log in with your Claude account.
3. Install ffmpeg (`winget install Gyan.FFmpeg`). It makes the frame strips.
4. In the panel, go to **Toolkit > Settings > Check Claude Code & ffmpeg**. If either isn't found, paste its full path in the box.

Speed: about 8 seconds per batch of 12 clips. Ratings are cached per file, so a rebuild with a new seed or new settings doesn't call Claude again. Use **Clear ratings** to force a fresh look.

The account belongs to whoever is logged in to Claude Code on that PC. On your friend's PC, they should log in with their own Claude account.

## Control After Effects from chat (Claude Code, Antigravity, Claude Desktop)

FestCut includes an MCP server, so an AI agent can edit in After Effects for you. For example: *"Look at my clips, pick the best ones and build a 20 s edit to song.mp3, then add a zoom on the drop."* The agent can also see the result: `preview_frame` renders a frame and sends it back as an image, so it can check its own work.

```
Claude Code / Antigravity / Claude Desktop
      │  MCP (stdio)
mcp/server.js ── 127.0.0.1 + secret token ──► FestCut panel in After Effects ──► host.jsx
```

**Setup:** `install.bat` does it automatically if Node.js is installed. It runs `mcp/register.js`, which adds FestCut to whichever of these it finds: Claude Code, Antigravity (CLI and IDE share one config) and Claude Desktop. To do it by hand:

```
claude mcp add --scope user festcut -- node "%APPDATA%\Adobe\CEP\extensions\FestCut\mcp\server.js"
agy mcp add festcut node "%APPDATA%\Adobe\CEP\extensions\FestCut\mcp\server.js"
```

Remove it again with `node mcp/register.js --remove`.

**Permissions:** in chat, Claude Code and Antigravity ask before each FestCut tool call. Pick "always allow" to stop the prompts. In headless mode (`-p`) nobody can answer those prompts, so allow the FestCut tools up front:

```
claude -p --allowedTools "mcp__festcut" "build an edit from my selected clips to song.mp3"
agy --settings "{\"permissions\":{\"allow\":[\"mcp(festcut/*)\"]}}" -p "build an edit from my selected clips to song.mp3"
```

(For `agy`, `--settings` must come before `-p`.)

**Use it:** open After Effects and keep the FestCut panel open (the AI agents box in Settings shows "Listening…"). Then ask your agent to "check FestCut status". Each agent uses its own login and subscription: Claude Code and Claude Desktop use your Claude account, and Antigravity uses your Google account.

**Tools the agent gets:** `status`, `list_items`, `get_comp`, `open_comp`, `import_files`, `analyze_music`, `clip_frames` (sees a clip), `build_edit` (with the agent's own clip ratings), `add_effect`, `add_beat_markers`, `cut_to_beats`, `speed_ramp`, `add_grade`, `preview_frame` (sees the result), `run_extendscript` (anything else: text, masks, keyframes, render queue) and `undo`.

**Safety:** the panel only listens on `127.0.0.1` and needs a random token. The token is stored in `%APPDATA%\FestCut\bridge.json` and changes every time the panel opens. Browser requests are refused. `run_extendscript` can do anything a script can, including file access, so untick **Allow agents to run custom ExtendScript** if you don't want that. Every action is one undo step.

## Audio formats

WAV and MP3 are decoded by the panel itself. For M4A/AAC or video files, install ffmpeg and add it to PATH, or convert the song to WAV or MP3 first.

## When something goes wrong

- The panel shows a red error at the bottom, along with the host.jsx line number if the error came from the After Effects side.
- Full console: while the panel is open, go to `http://localhost:8088` in Chrome.
- On a non-English After Effects install, an effect setting may not apply. Send me the error and I'll fix it.

## Developer notes

| File | What it does |
|---|---|
| `js/beats.js` | Beat detection (onset envelope, then tempo, then dynamic-programming beat tracking) |
| `js/plan.js` | Turns the beats and clips into an edit decision list. Seeded, so it's repeatable |
| `jsx/host.jsx` | Builds the plan in After Effects. ES3 only: no `JSON`, `forEach`, `let` or arrow functions |
| `js/claude.js` | Claude Code bridge: frame strips with ffmpeg, then `claude -p` ratings, then a cache |
| `js/bridge.js` | Local HTTP bridge inside the panel that the MCP server talks to (all agent tools live here) |
| `js/main.js` | Panel UI, audio decoding and the bridge to host.jsx |
| `mcp/server.js` | MCP server (stdio, no dependencies) for Claude Code, Antigravity and Claude Desktop |
| `mcp/register.js` | Adds the MCP server to the AI tools on this PC (`--remove` to undo) |
| `tools/test-plan.js` | `node tools/test-plan.js song.mp3`: tests beats and the plan without After Effects |
| `tools/mock-ae.js` | `node tools/mock-ae.js`: runs host.jsx against a fake After Effects API to catch script errors |
| `tools/fake-bridge.js` | `node tools/fake-bridge.js song.mp3 clip1.mp4 ...`: the real bridge on the fake After Effects, for testing MCP clients |

Not built yet: `.zxp` packaging for a signed install.
