# Piko

![Piko demo showing a page element selected for Claude Code in Chrome’s side panel](docs/piko-demo.gif)

Piko brings a local Claude Code or Codex terminal into Chrome’s side panel. Use it to show an agent what you see in the browser while it works on your local code. The **project folder** tells the agent which code to work on. The **bound tab** tells Piko which page to inspect. There is no separate chat website or macOS menu-bar app.

For example, if a button looks wrong, use **Pick**, select the button, and ask “Why does this overflow on mobile?” If it looks right but fails when clicked, use **Bug** to record the failing interaction instead.

## Install on macOS, Linux or Windows

Run the installer from any directory as your usual user. It downloads the latest release for your OS and CPU, verifies its SHA-256 checksum and installs the CLI, bundled Node runtime and Chrome extension. Install Chrome and sign in to Claude Code or Codex CLI to start a chat.

**macOS or Linux**

```sh
installer=$(mktemp) && curl -fsSL https://github.com/Bariskau/piko/releases/latest/download/install.sh -o "$installer" && sh "$installer"
```

**Windows PowerShell**

```powershell
$installer = Join-Path $env:TEMP ("piko-" + [guid]::NewGuid() + ".ps1")
try {
    Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -Uri 'https://github.com/Bariskau/piko/releases/latest/download/install.ps1' -OutFile $installer
    Unblock-File -LiteralPath $installer
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File $installer
    if ($LASTEXITCODE) { throw "Piko installer exited with code $LASTEXITCODE" }
} finally {
    Remove-Item -LiteralPath $installer -ErrorAction SilentlyContinue
}
```

Open a new terminal after installation. Then follow [Connect Chrome and start a chat](#connect-chrome-and-start-a-chat).

### Offline ZIP installation

Choose the filename for your machine. For a published version, look under **Releases → Assets** in the project repository. Local builds put the same files in `dist/v0.6.1/<platform>-<arch>/`.

| Operating system | ARM64 | x64 (Intel or AMD) |
| --- | --- | --- |
| macOS 13.5+ | `piko-v0.6.1-darwin-arm64-offline.zip` (Apple Silicon) | `piko-v0.6.1-darwin-x64-offline.zip` (Intel Mac) |
| Linux with glibc 2.34+ | `piko-v0.6.1-linux-arm64-offline.zip` | `piko-v0.6.1-linux-x64-offline.zip` |
| Windows 10/11 | `piko-v0.6.1-win32-arm64-offline.zip` | `piko-v0.6.1-win32-x64-offline.zip` |

### macOS and Linux

Extract the entire ZIP. In the folder containing `install.sh`, run the installer as your usual user. It verifies the archive and registers Piko with Chrome.

```sh
sh ./install.sh --offline
```

If Bash or Zsh cannot find `piko`, run `export PATH="$HOME/.local/bin:$PATH"` in that terminal. Add the same line to your shell profile to keep it in future sessions.

On macOS, the system file picker works through `osascript`. The shell installation requires no Swift build or separate Piko app signature. On Linux, the **+ file** picker needs a desktop session and Python 3 with Tk (`python3-tk` on Debian or Ubuntu). You can also register your current project from a terminal with `piko .`, including in a headless session.

### Windows with PowerShell

Open PowerShell in the folder containing the Windows ZIP you downloaded from the trusted release source. Run the commands below as your usual Windows user. They select the ZIP for your CPU, unblock it for local use, extract it and run the installer. Piko and its providers run natively on Windows without WSL.

```powershell
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = @{ AMD64 = 'x64'; ARM64 = 'arm64' }[$cpu]
if (!$arch) { throw "Unsupported Windows CPU: $cpu" }
$zip = Get-Item -LiteralPath ".\piko-v0.6.1-win32-$arch-offline.zip" -ErrorAction Stop
$folder = Join-Path $zip.DirectoryName $zip.BaseName
Unblock-File -LiteralPath $zip.FullName
Expand-Archive -LiteralPath $zip.FullName -DestinationPath $folder -Force -ErrorAction Stop
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File (Join-Path $folder 'install.ps1') -Offline
```

`RemoteSigned` applies to the installer process and respects organization-managed policies. When installation finishes, **open a new PowerShell window** to pick up `piko` on your user `PATH`.

### Connect Chrome and start a chat

1. Open a terminal in the project folder and run `piko .`. This starts or reuses the service and adds the folder to the panel. Run `piko status` to confirm the service is running.
2. In Chrome, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the extension folder printed by the installer. On macOS and Linux it is `~/.local/share/piko-cli/current/build/extension`. On Windows it is `%LOCALAPPDATA%\PikoCLI\current\build\extension`. Selecting this stable folder lets Chrome follow future Piko updates.
3. Open the page you want to inspect, click the Piko toolbar icon and select your project from the folder menu. Choose **New chat** and then **Claude** or **Codex**. Piko remembers the last folder for use on another tab. **Conversations** lists chats started in Piko.

Piko detects installed Claude Code and Codex executables on macOS, Linux and Windows. An empty path field uses automatic discovery and shows **Auto-detected** when the CLI responds. Clear a saved path and click **save** to return to automatic discovery. On Windows, Piko checks the native Claude and Codex install folders and the per-user npm directory even if Chrome started before PATH changed. [Claude Code setup](https://code.claude.com/docs/en/setup) · [Codex Windows installer](https://releases.openai.com/codex/install.ps1)

If a provider is missing, run `claude --version` or `codex --version` in the same terminal and sign in through the provider CLI. In **Settings → General → CLI providers**, click **check again**. For a custom installation, enter the absolute path to its executable and click **save**. If the panel shows **Bridge unavailable**, run `piko start` and click **Retry**.

To work on a standalone HTML file, use **Settings → Projects → Import HTML**. For React, Vue, Svelte or another stack, use your usual dev command with Piko. [Local apps and HTML](#work-with-local-apps-and-html) covers both workflows.

## What do the toolbar tools do?

Browser tools act on the bound tab. An attachment goes into the **terminal draft**: add your question and press Enter when ready. Piko does not submit it for you.

| Tool | What to use it for |
| --- | --- |
| **Pick** | Select one page element. Inspect its DOM details, position and available source hints. A hint is not a verified file or line without a source match. |
| **Grid** | Get a map of inspectable elements when you need more context than a single pick. This is not a CSS Grid editor. |
| **Shot** | Capture the visible page as a screenshot. |
| **Region** | Drag a rectangle on the page to capture just that area. |
| **File** | Add local file or folder paths to the prompt. Use the system picker for original paths, or drag from Finder on macOS. |
| **Bug** | Record a short network and JavaScript error report while reproducing a problem. |

Press Esc on the page or in the panel, or click the active tool again, to cancel selection. Reloading or closing the target tab also ends selection.
Panel cancellation asks the bound page to remove that specific picker. Pick and Region also work with an older 0.5.0 service, without stopping live terminals. Frames requires an updated service. If the page cannot confirm cancellation, refresh the target tab.

Hover over a terminal toolbar button or focus it with Tab to see its name and what it does. Escape dismisses the tooltip. **Region** (crop icon) adds one screenshot of a selected area.

**Frames** (video icon): drag a viewport region to capture six time-labelled samples as one image in the chat draft. For animation bugs, Claude and Codex can call `capture_animation_frames` directly with viewport coordinates, 2–12 samples and a target interval of 50–1000 ms. Six is a default, not a requirement. This samples screenshots, not every rendered frame. Stop the Bug recorder first; both tools use Chrome’s debugger.

If Piko says you switched tabs, go back to the page you meant to inspect and check the panel’s tab binding. **Source Link** serves a different purpose: it connects an element on a running local app to the project’s source code. Check its status under **Settings → Projects**.

### Work with local apps and HTML

#### Link a Vite or webpack development page to its source

1. Open a terminal in the app directory that contains its `package.json`. In a monorepo, use the package that serves the page. Run `piko .` to add that directory to Piko.
2. Start the dev server from that directory with `piko source run --` in front of your usual command. If you already have the app running, restart that dev server with the prefix. For example, use `piko source run -- npm run dev` if the `dev` script runs Vite or `webpack serve`. If your script is named `start`, use `piko source run -- npm start`. The same syntax works in PowerShell and Unix shells. Keep this terminal open.
3. Open the HTTP(S) URL **printed by that server** in Chrome. Click the Piko toolbar icon on that tab, select the same project folder in the panel, then open **Settings → Projects** and expand the project. Under **Source Link**, click **Check bound page**. After the first check the button reads **Check again**.
4. Look for **Source links verified on this page.** This means Piko matched at least one rendered element to a current project file. Use **Pick** on the element you want to change. Piko checks that element separately. For a directly marked element, it verifies the project, file contents, line and column before reporting an exact edit location. An unmarked child can still provide a hint from a marked ancestor.

The adapter adds source locations to rendered elements during development. You can keep your existing source map settings.

| How the page is built | Where exact locations come from |
| --- | --- |
| Vite dev server | The Vite plugin processes `index.html` and supported project modules. It recognizes HTML elements, Vue templates, React JSX/TSX elements such as `<button>`, and Svelte elements. |
| webpack dev server | The webpack loader processes the same source forms in modules compiled in development mode. HTML served directly from a static directory bypasses the loader. Vue CLI projects can use the webpack integration with a CommonJS `vue.config.js` or `vue.config.cjs`. |
| Another bundler or template compiler | Pick and Grid can inspect the rendered page. For exact positions, integrate the compiler hook described below. |

Piko prepares the automatic launcher outside your project and loads your existing config. Vite accepts JS and TS configs. The automatic webpack launcher accepts JS, CJS and MJS configs. If the package contains both bundlers, select the one that serves this page. For example, if the `dev` script runs webpack with `config/webpack.dev.cjs`, use `piko source run --bundler webpack --config config/webpack.dev.cjs -- npm run dev`. For Vite, use `--bundler vite`. **Source Link** also offers a command for the detected package manager and scripts.

**If the check finds no match**, confirm that the browser URL and port belong to the Piko-launched server. After an edit, wait for the dev server to rebuild, reload the tab and click **Check again**. If the page belongs to another package, select its folder. If a custom server starts Vite or webpack through a JavaScript API, open **Manual plugin** in Source Link, add the shown adapter to the config your server actually loads, and restart it. Production builds omit Piko’s development markers.

#### Link another compiler

When launched with `piko source run -- <command>`, a development process receives the adapter path in `PIKO_SOURCE_ADAPTER`. A compiler plugin can load it with `require(process.env.PIKO_SOURCE_ADAPTER)` and call `transformSource(text, absoluteFilename, projectRoot)` before compiling recognized syntax. Use the returned code and map when available, or keep the input when it returns `null`.

For a custom template language, call `createSourceMarker(projectRoot, absoluteFilename, originalText)` once per source file. When it returns a function, call that function with the original one-based line, column and rendered tag name. Emit the returned value as the element’s `data-piko-source` attribute in development. The [esbuild example and browser test](scripts/source-run-smoke.ts) shows this for a custom template compiled to an `<h1>`.

#### Edit a standalone HTML page

Choose **Settings → Projects → Import HTML**. Select an HTML file for a self-contained page, or a folder or ZIP to include CSS, scripts and images. Open **Preview** and start a chat with that project selected. Claude or Codex edits the imported copy directly, with no dev server or source adapter to configure. **Export ZIP** downloads the edited site.

### Record a bug

1. In a chat bound to the affected HTTP(S) tab, click **Bug** *before* reproducing the issue. You do not need to open DevTools. Chrome may show its debugger banner during capture.
2. Repeat the failing action, such as clicking **Save**, then click **Stop**. Open **Review events** to inspect the report.
3. Choose **Discard** to drop it or **Add to chat** to insert a conversation-local reference such as `[Bug:1]`. Add a question (“Which request failed when I clicked Save?”) and press Enter.

Capture stops on navigation, debugger disconnect or after 60 seconds. The report holds up to 100 events: completed main-frame Fetch/XHR requests and JavaScript error categories. It is **not a HAR or a console transcript**: it does not include earlier traffic, raw URLs, request bodies, headers or console message text. To share what the failure looked like, add a **Shot** or **Region** separately.

## Skills

A skill is an instruction for new agent sessions, not a tool permission. **Settings → Skills** shows Piko’s own catalog. Choose **Add skill**, edit the YAML template, and save it. You can also edit, disable or delete an existing entry. **Open a new chat to try a changed skill**; a running terminal keeps the instructions it started with.

The [seed catalog](seeds/skills/default-skills.yaml) includes Figma design reading, browser verification and Bug report diagnosis. Three frontend skills also ship enabled for standalone HTML and projects using any framework or build tool.

- **Frontend design from a brief or prototype** turns the user's main task and design references into a screen using the project's components, content and visual language.
- **Frontend interactions and data states** covers controls, data ownership, pending requests, failures and recovery.
- **Responsive layout and accessible navigation** covers reflow with realistic content, keyboard focus, dialogs and reduced motion.

On startup, Piko adds newly shipped defaults once. If the catalog is full, it retries the remaining defaults on a later startup. It preserves your edits and disabled state and does not restore seeds you deleted. Project-specific skills apply only to matching projects. Piko injects its skills and MCP tools only into sessions it launches.

## Service, updates and removal

Closing Chrome does not mean an agent has finished. Piko gives a newly opened, unused terminal five minutes without a connected terminal panel before releasing it. Reconnecting cancels the timer. Any possible draft, previous use, agent work, or uncertain transcript protects the process; a silent terminal is not proof a job is done. History entries are not deleted. **Terminal open** means the process exists, not that the model is working.

After a browser restart, open Piko on the page you intend to use, then select your live conversation. If the previous tab is disconnected, **Continue here** asks before linking the same terminal to this page; it does not interrupt a job or discard its draft. **Close terminal** explicitly ends the process instead. Only conversations with a saved provider transcript can be resumed after closing.

| Command | Result |
| --- | --- |
| `piko` | Start or reuse the service and open the management menu. |
| `piko .` | Register the current project folder and start or reuse the service. |
| `piko extension` | Print the installed extension folder. |
| `piko status` | Check whether the service is running without starting it. |
| `piko start` | Start without opening the menu. |
| `piko stop` | Stop an idle service. Finish live terminals first. |

Builds configured with a GitHub release repository use the GitHub CLI (`gh`) to check for updates. Select **Update** in the Piko CLI menu when a new version is available. Piko verifies the archive’s SHA-256 digest and keeps the previous package. You can stage an update while terminals are open. Finish them before switching versions.

To update manually on any OS, finish your terminals, run `piko stop`, then use the new release’s ZIP and the installer command for your platform above. In the PowerShell example, change `v0.6.1` in the ZIP filename to the version you downloaded. Keep Chrome pointed at the same `current` extension folder. If it shows the old panel, click **Reload** for Piko in `chrome://extensions`.

To uninstall, run `piko stop`, remove the Chrome extension, and remove the installation files for your OS.

- On Unix remove `~/.local/bin/piko` and `~/.local/share/piko-cli`. Remove the `local.piko.cli.json` host manifest from `~/Library/Application Support/Google/Chrome/NativeMessagingHosts` on macOS, or `$XDG_CONFIG_HOME/google-chrome/NativeMessagingHosts` (by default `~/.config/google-chrome/NativeMessagingHosts`) on Linux.
- On Windows remove `HKCU\Software\Google\Chrome\NativeMessagingHosts\local.piko.cli`, the `%LOCALAPPDATA%\PikoCLI\bin` entry from your user PATH and `%LOCALAPPDATA%\PikoCLI`.

Projects and Piko data are stored separately. Piko uses `~/Library/Application Support/Piko Terminal Next` on macOS, `$XDG_DATA_HOME/Piko Terminal Next` on Linux (default `~/.local/share` for `XDG_DATA_HOME`) and `%LOCALAPPDATA%\Piko Terminal Next` on Windows.

## Development

With Node 24.14.1 or a supported newer Node and npm, run from the repository root:

```sh
npm ci
npm run dev
```

Use **Show extension folder** in the dev menu to load the development extension. The dev build uses a separate native host. After an extension change, rebuild and click **Reload** in Chrome. For service changes, finish active work and stop the idle dev service before restarting. Use `npm run dev` for a checkout and `piko` for an installed release.

The Vue side panel lives in `extension/panel/`, browser integrations in `extension/`, the local API and terminal in `server/`, and packaging in `scripts/`. The local service opens the system file picker and returns the selected absolute paths. The macOS helper also resolves Finder drag paths. See the [macOS helper](native/macos-files.js), [Linux helper](native/linux-files.py) and [Windows helper](native/windows-files.ps1).

Read [AGENTS.md](AGENTS.md) for design and testing conventions, [CLAUDE.md](CLAUDE.md) for Claude’s entry point, and the [CLI notes](cli/README.md) for service development.

## CI and releases

[CI](.github/workflows/ci.yml) runs on pull requests and pushes to main or master. It checks types, lint, the unit suite (including installation and updates), and the built panel at seven viewport sizes in Chromium. Browser checks use a temporary Chrome profile, a synthetic site and isolated provider sessions. To reproduce the macOS checks, use Node 24 and the temporary provider commands from the workflow’s setup step.

```sh
npm run typecheck
npm run lint
npm test
npx playwright install chromium
npm run test:ui
npm run test:connection
node scripts/attachment-reference-smoke.ts
node scripts/bug-capture-smoke.ts
PIKO_SMOKE_PROVIDER=codex node scripts/bug-capture-smoke.ts
```

The [release workflow](.github/workflows/release.yml) does **not** publish on an ordinary push:

1. Set the same numeric version in `package.json`, `package-lock.json`, and `extension/manifest.json`. Keep the extension’s manifest key unchanged: installed extension identity depends on it.
2. When authorized to release, tag the reviewed commit `vX.Y.Z`. Pushing the tag reruns CI. A failing check blocks publication.
3. The [platform package workflow](.github/workflows/platform-packages.yml) builds x64 and ARM64 packages for macOS, Linux and Windows. Each job installs the archive in an isolated environment, opens both provider PTYs with test fixtures, exercises the Chrome host handshake and checks a source command, HTML markers and HTML import/export. Manual workflow runs produce downloadable build artifacts. The tag workflow publishes after both verification and packaging succeed.

For a local build, run `npm run package:cli` on the target OS and look in `dist/vX.Y.Z/<platform>-<arch>/`. Linux packaging compiles node-pty and needs Python, make and a C++ compiler. macOS can also build a DMG with `npm run package:dmg`. Set `PIKO_RELEASE_REPOSITORY=OWNER/REPO` when building a distribution that should check GitHub for updates. Offline installations work without GitHub access.
