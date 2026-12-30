# DevDock

Keep your `npm run …` dev scripts running in one window, restart any of them with
one click, and get the same set back the next time you launch.

- **Runs in WSL, shows on Windows.** A small Node server in WSL runs each script with
  `bash -lc` in the right folder. The UI opens in an Edge or Chrome app window on
  Windows.
- **Restart kills the whole tree.** Each script gets its own process group. Restart
  sends SIGTERM to npm → sh → node → any child processes, waits for them to exit
  (SIGKILL after 5 s), then starts the script again. Ports are free before the new
  run begins.
- **Status:** Running / Stopping / Stopped / Exited / Crashed (with exit code), uptime,
  pid, restart count, and the first `http://localhost:…` URL the script prints.
- **Logs:** live coloured output per terminal (xterm.js, 20k lines of scrollback). Each
  terminal also writes `~/.devdock/logs/<id>.log`. **⋯ → Open full log file** shows the
  whole log as plain text.
- **Remembers everything:** `~/.devdock/state.json` stores each terminal's name, folder,
  command, and whether you left it running. On launch, the ones you left running start
  again.
- **Extras:** optional restart-on-file-change, send a line to stdin, open a bash shell
  in the folder (Windows Terminal), open the folder in VS Code, drag to reorder, and
  Restart all / Stop all.
- **Start order for Restart all:** in **Edit…**, tick the terminals that this one
  waits for. Restart all stops every terminal, then starts each one after the
  terminals it waits for show their URL. If a terminal shows no URL in 60 s, or
  stops, the next terminal starts anyway. Restart and Start on one terminal do
  not use this setting.

## Install

```bash
cd ~/code/devdock
npm install
bin/install-shortcut.sh     # adds "DevDock" to the Start Menu and Desktop
```

The script copies the DevDock icon to `%LOCALAPPDATA%\DevDock`. To update the
shortcuts or the icon, run the script again.

To change the icon colors, edit `public/icon.svg`. Then run
`python3 bin/make-icon.py` to make `public/icon.ico` again, and run
`bin/install-shortcut.sh`.

Then launch **DevDock** from the Start Menu. You can also run `bin/devdock.sh` from a
WSL terminal.

## Closing and quitting

**Stop scripts when this window closes** and **Quit DevDock** are in the **⋯** menu
beside the DevDock name, at the top of the sidebar.

| You do | What happens |
|---|---|
| Close the window (with **Stop scripts when this window closes** on, the default) | After 15 s with no window open, scripts stop and DevDock exits. Next launch restarts them. |
| Close the window (option off) | Scripts keep running in the background. Launch again to reopen the window. |
| **Quit DevDock** | Stops every script, saves, and exits. Next launch restarts them. |
| **Stop** on a terminal | Stops it and remembers that you stopped it, so it won't auto-start next time. |

## Keyboard

`Alt+R` restart · `Alt+S` start/stop · `Alt+N` new terminal · `Alt+1…9` switch terminal

## Notes

- Folders can be typed as `~/code/app`, `/home/…`, `C:\code\app`, or `\\wsl.localhost\Ubuntu\…`.
- nvm is loaded before scripts run, so they use the same Node as your terminal. If a
  project has an `.nvmrc`, use the command `nvm use && npm run dev`.
- Scripts run with pipes, not a real TTY. Output keeps its colour (`FORCE_COLOR=1`), but
  interactive key shortcuts like Vite's `r`/`q` don't work. Use the Restart button.
- File watching uses inotify. It works for projects on the Linux filesystem (`~/…`), but
  not reliably on `/mnt/c/…`.
- The server listens on `127.0.0.1:4280` only and rejects requests from other origins.
  Set `DEVDOCK_PORT` / `DEVDOCK_HOME` to change the port or the data folder.

## Settings

The Start Menu shortcut does not read `~/.bashrc`. Put settings in
`~/.devdock/settings.env`, one `KEY=value` per line:

```bash
DEVDOCK_BROWSER=chrome
```

| Setting | Values | Default |
|---|---|---|
| `DEVDOCK_BROWSER` | `edge`, `chrome`, or `default` (your Windows default browser, in a normal tab) | `edge` |
| `DEVDOCK_PORT` | A port number | `4280` |

A variable that is already set in the shell overrides the file. If the browser
does not start, DevDock opens the URL in your default browser.
