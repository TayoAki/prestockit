# PreStockIt release board

Run from the application repository on macOS or Linux with Python 3.9 or newer. The tracker uses local Markdown and a searchable HTML snapshot. It needs no account, package install, server or network.

## Start a private board

A fresh clone includes blank checklists for tickets 356–362. Run `init` once in an empty location. It refuses to overwrite an existing tracker or board.

```sh
python3 tools/release-board.py init
python3 tools/release-board.py
```

If you already have the workspace tracker, skip `init`. The second command renders [the local snapshot](../../PreStockIt-Launch-Board.html) from `../.scratch/sprig/issues/` and leaves the Markdown unchanged. Paths are relative to the repository, regardless of your current directory.

For an isolated copy, put `--root "$HOME/.prestockit-qa"` before the command on **every** invocation. The snapshot then lives in that folder unless you also supply `--output /path/to/board.html`.

## Record verification

Use actual observations in place of the example text. Open a ticket from the board to see its checks in order. Each command refreshes the snapshot. Reload the page after changes.

```sh
python3 tools/release-board.py update 359 --stage waiting --event 'Awaiting device access'
python3 tools/release-board.py update 359 --stage active
python3 tools/release-board.py update 359 --check 1 --evidence 'Permission tests passed locally'
python3 tools/release-board.py update 359 --stage verify --event 'Review the recorded checks'
python3 tools/release-board.py update 359 --stage done --answer 'Summarize the verified outcome'
python3 tools/release-board.py reopen 359 --reason 'Access rules changed'
```

- Each `--check N` needs evidence. Repeat the option for checks sharing evidence. Events and evidence append under `## Comments` with the UTC date.
- Add `Blocked by: 356, 357` beside the stage in a ticket to require both prerequisites. The board shows waiting until every dependency is resolved. A manually selected waiting stage stays set. Cycles within this release are rejected.
- `done` requires every check and an answer. It changes the status from claimed to resolved, writes `## Answer` and adds a linked summary under `## Decisions so far` in the tracker's `map.md`.
- Reopen resolved dependents first. Reopening archives the answer in the activity history, removes its current map entry and resets all checks for that ticket. If an external prerequisite reopens, affected resolutions stop counting while blocked.

## Keep local evidence private

New tracker directories are owner-only (0700). Files written by the tool are owner-only (0600). The HTML includes your observations and links to local files. Keep the tracker and snapshot outside source control. Use sanitized summaries in commands, including in shell history. Omit buyer details, tokens, private links and raw logs.

The CLI serializes writes. Finish manual Markdown edits before running it. Run `python3 tools/test_release_board.py` to verify the workflow in temporary folders.
