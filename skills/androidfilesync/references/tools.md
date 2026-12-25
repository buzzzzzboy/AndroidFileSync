# AndroidFileSync MCP tool reference

All device paths are absolute Android paths. "Write" tools return `structuredContent` with the
fields listed; failures are `{ item, error }` objects.

## Browse

| Tool | Parameters | Returns |
| --- | --- | --- |
| `get_status` | none | `appVersion`, `ready`, `device { connected, deviceName, deviceSerial, connectionType (USB/WiFi), currentPath, selectionCount }` |
| `list_files` | `path`; `include_hidden` (false); `pattern` (glob, case-insensitive); `limit` (200, max 2000); `offset` (0) | `path`, `total`, `offset`, `entries [{ name, path, isDirectory, size, modified }]`; folders first, then by name |
| `open_folder` | `path` | `currentPath`; navigates the app window only |
| `get_selection` | none | `currentPath`, `items [entry]`: what the user selected in the app |

## Rename

| Tool | Parameters | Returns |
| --- | --- | --- |
| `rename_file` | `path`, `new_name` (name only, no `/`) | `oldPath`, `newPath`. Fails if the name exists. |
| `batch_rename` | `folder` + `pattern` / `include_folders` / `include_hidden`, **or** `paths`; `find`, `replace`, `regex`, `ignore_case`, `template` (`{name}{ext}`), `extension`, `letter_case` (none/lower/upper), `start` (1), `pad`, `sort` (name/modified), `dry_run` (**true**) | `dryRun`, `changes [{ path, oldName, newName, newPath }]`, `unchanged`, `errors [{ path, error }]`; when applied, also `renamed [{ oldPath, newPath }]`, `failed` |

## File operations

| Tool | Parameters | Returns |
| --- | --- | --- |
| `create_folder` | `parent_path` (must exist), `name` | `path` |
| `move_to_trash` | `paths` (≤500) | `trashed [path]`, `failed`. Goes to the app's Trash, restorable. |
| `list_trash` | none | `items [{ id, name, originalPath, isDirectory, deletedAt }]` |
| `restore_from_trash` | `ids` (from `list_trash`) | `restored [{ id, path }]`, `failed`. Refuses when the original path is occupied. |
| `copy_items` | `paths`, `destination`, `on_conflict` (fail / skip / keep_both) | `done [{ from, to }]`, `skipped [path]`, `failed` |
| `move_items` | same as `copy_items` | same |

`fail` checks every item first and changes nothing if any name clashes. Copying an item into its
own folder always produces `name_copy`.

## Transfers

| Tool | Parameters | Returns |
| --- | --- | --- |
| `download_to_mac` | `paths` (files or folders), `local_directory` (absolute or `~`, created if missing), `on_conflict` (fail / skip) | `queuedCount`, `totalBytes`, `skipped [macPath]`, `failed`, `sample [macPath ≤50]` |
| `upload_from_mac` | `local_paths` (files or folders), `destination` (device folder, created if missing), `on_conflict` (fail / skip) | same shape, with device paths |
| `get_transfer_status` | none | `downloads` / `uploads`: `{ active, completed, total, scanning }` |

Transfers return once queued; the app runs them in the background with progress in its window.

## Error codes (in the error text)

| Situation | Typical message |
| --- | --- |
| Name already taken | "… already exists …" / "Already in <folder>: …" |
| Missing item | "… does not exist on the device." |
| No device | "No Android device is connected." |
| Not enough space | "Upload needs X but only Y is free …" |
| Protected path | "Refusing to modify the storage root …" |
