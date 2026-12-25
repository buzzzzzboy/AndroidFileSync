---
name: androidfilesync
description: Operate files on the user's Android phone through the AndroidFileSync Mac app and its MCP tools (get_status, list_files, rename_file, batch_rename, move_items, move_to_trash, download_to_mac, upload_from_mac…). Use this whenever the user wants to look at, rename, sort, tidy, move, copy, delete or back up anything on their Android phone or tablet, or transfer files between the phone and the Mac, even if they only say "my phone", "手機", "the photos on my Pixel", "Camera folder", "WhatsApp images" or "the files I selected", and even when they don't name AndroidFileSync.
---

# AndroidFileSync

AndroidFileSync is a Mac app that manages an Android device over ADB. Its MCP server (`androidfilesync`) lets you drive the app: every change goes through the same code as the app's buttons, so the user sees the result in the app window straight away.

The user's files are often irreplaceable (photos, chat media, documents). Work the way a careful assistant with someone else's phone would: look first, show what you're about to do, act in one go, then report exactly what happened.

## 1. Check the connection first

Call `get_status` before anything else. It tells you:
- whether the app is reachable, and
- which device is connected, which folder the app is showing, and how many items the user has selected.

If it fails, tell the user how to fix it instead of retrying blindly:

| Error says | Tell the user |
| --- | --- |
| "control is not available" / "Allow MCP Control" | Open AndroidFileSync and tick **AndroidFileSync → Allow MCP Control** in the menu bar |
| "Cannot reach AndroidFileSync" | The app quit or crashed; reopen it |
| "restarted" (bad token) | The app was just restarted; simply call the tool again |
| "No Android device is connected" | Plug in USB (or connect over WiFi) and allow USB debugging on the phone |
| "main window is not ready" | Wait a moment for the window to open, then retry |

If the tools themselves are missing, the MCP server isn't installed: point the user to `mcp-server/README.md` in the AndroidFileSync repo.

## 2. Paths

Device paths are absolute Android paths, never Mac paths. `/sdcard` and `/storage/emulated/0` are the same internal storage, so use whichever form `list_files` returns. SD cards appear as `/storage/XXXX-XXXX`.

Common places:
- Camera: `/sdcard/DCIM/Camera`
- Screenshots: `/sdcard/Pictures/Screenshots` (some phones: `/sdcard/DCIM/Screenshots`)
- Downloads: `/sdcard/Download`
- WhatsApp media: `/sdcard/Android/media/com.whatsapp/WhatsApp/Media`
- Telegram: `/sdcard/Telegram` or `/sdcard/Download/Telegram`

Folder names vary between phone makers. Don't guess: when you're unsure, `list_files` the parent to find the real name.

Mac paths (for download and upload) may start with `~`, for example `~/Downloads/Phone backup`.

## 3. Resolving what the user means

- **"These files" / "the selected ones" / "what I picked"**: call `get_selection`. If nothing is selected, ask the user to select the files in the app, or ask which ones they mean.
- **"This folder" / "here"**: the folder in `get_status` → `currentPath`.
- **A description** ("photos from March", "all the PDFs"): `list_files` with a `pattern` (e.g. `*.pdf`), then filter by the `modified` dates yourself. Results are paged (200 at a time by default), so follow the `offset` hint until you have everything.
- To show the user a folder you're talking about, use `open_folder`. It only navigates the app; it changes no files.

## 4. Changing things safely

Why these habits matter: a rename or move of hundreds of files is tedious to undo by hand, and there is no global undo.

1. **Look before you change.** List the folder first so you work from real names, not assumptions.
2. **Preview bulk renames.** `batch_rename` defaults to `dry_run: true`. Show the user the preview (or a representative sample when it's long), get a yes, then call again with the *same arguments* plus `dry_run: false`. Recomputing from the same arguments guarantees that what runs is what they approved.
3. **Confirm before trashing or moving many items.** Say the count and where they're going. A single obvious item the user named explicitly doesn't need a second confirmation.
4. **Deleting means Trash.** `move_to_trash` puts items in the app's Trash on the device; `restore_from_trash` (ids from `list_trash`) brings them back. There is no permanent delete through these tools. If the user wants space freed for real, tell them to empty the Trash in the app.
5. **Nothing overwrites.** On a name clash the default `on_conflict: "fail"` changes nothing and lists the clashes. Then let the user choose:
   - `skip`: leave the clashing items alone, do the rest, or
   - `keep_both` (copy and move only): save under `name_copy`.

   Don't switch policies on your own just to make an error go away.
6. **Report precisely.** Every write tool returns what succeeded, what was skipped and what failed. Relay the failures with their reasons; never summarise a partial result as "done".

## 5. Recipes

**Rename one item**: `rename_file(path, new_name)`. `new_name` is just the name. To move an item into another folder, use `move_items` instead.

**Bulk rename** (`batch_rename`). Choose either `folder` (+ optional `pattern`) or an explicit `paths` list. The rules apply in this order:
1. `find`/`replace` on the name without its extension (`regex: true` for patterns, with `$1` for groups)
2. `extension`
3. `template`
4. `letter_case`

Template placeholders: `{name}`, `{ext}` (with dot), `{n}` (counter; `start`, `pad`, `sort: "name" | "modified"`), `{date}` (YYYY-MM-DD from the modification date), `{parent}`.

Examples:
- Number trip photos by time taken: `folder:"/sdcard/DCIM/Camera", pattern:"*.jpg", template:"Kyoto_{n}{ext}", sort:"modified"`
- Spaces to underscores: `find:" ", replace:"_"`
- `.jpeg` to `.jpg`: `pattern:"*.jpeg", extension:"jpg"`
- `IMG_20260304_101500.jpg` → `2026-03-04_101500.jpg`: `regex:true, find:"^IMG_(\\d{4})(\\d{2})(\\d{2})_", replace:"$1-$2-$3_"`

If the preview reports problems, adjust the rules; nothing runs until there are none. Two cases need two passes, renaming to temporary names first:
- **swaps and chains**: an item would take the name of another item in the same batch
- **case-only renames** (`a.JPG` → `a.jpg`): phone storage is usually case-insensitive, so the app sees the target as already existing.

**Organise into folders**: `create_folder(parent_path, name)`, then `move_items(paths, destination)`. `move_items` creates a missing destination by itself, so `create_folder` is only needed for empty folders.

**Back up to the Mac**: `download_to_mac(paths, local_directory)`. Folders keep their structure. The call returns as soon as the files are queued; the app shows progress. Check `get_transfer_status` only when the user asks or before a step that depends on the files being there, rather than polling in a loop.

**Send files to the phone**: `upload_from_mac(local_paths, destination)`. It checks free space first and fails cleanly ("insufficient_storage") rather than half-uploading.

**Clean up**: list the folder, propose what to remove with counts and sizes, get a yes, then `move_to_trash`. Afterwards mention that `restore_from_trash` can undo it.

## 6. Limits

- At most 500 paths per call and 1,000 items per `batch_rename` apply. Split larger jobs and report progress between batches.
- Storage roots (`/sdcard`, `/storage/emulated/0`) and the app's own Trash folder can't be renamed, moved or trashed.
- `list_files` hides names starting with `.` unless `include_hidden: true`.

For every tool's parameters and return fields, see `references/tools.md`.
