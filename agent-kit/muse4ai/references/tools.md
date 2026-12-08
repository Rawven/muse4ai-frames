# Muse4AI MCP tools

| Tool | What it does | Key fields |
|---|---|---|
| `muse_status` | Current state: enabled kinds, ready accounts, usage limits, your unfinished jobs. Read-only; never triggers a quota read. Each account also carries `video_quota` — the rolling 24 h ledger estimate below. | — |
| `muse_generate` | Queue an image or video on the user's Muse accounts. Returns job ids at once. | `kind` (`image`/`video`), `prompt` (≤ 4000), `request_id`, `repeat` (1–4), `account` (alias or `auto`), `reference_asset_id`, `reference_id`, `reference_ids`, `reference_image_base64`, `first_frame_id` + `last_frame_id` (video), `duration_seconds` (video, 2–40), `execution_path` (`auto`/`http`/`ui`), `aspect_ratio` (video: `16:9`/`9:16`/`1:1`/`4:3`/`3:4`/`3:2`/`2:3`), `characters` (video: up to 4 × `{name, reference_id?, appearance?}`), `pov_lock` (video), `wait_seconds` (≤ 50) |
| `muse_chat` | Send any prompt to Muse; get the answer verbatim, attached files and a `conversation_id`. | `prompt` (≤ 32000), `attachments` (reference ids or inline base64 files), `conversation_id`, `account`, `request_id`, `wait_seconds` |
| `muse_get_job` | One job: status, error, outputs with download links (60 minutes) and a preview. | `job_id`, `wait_seconds` |
| `muse_list_jobs` | Jobs made with this key, newest first. | `status`, `limit`, `cursor` |
| `muse_cancel_job` | Cancel an unfinished job. If Muse already started, it may still finish and count usage. | `job_id` |
| `muse_approve_job` | Resolve one of your jobs waiting in `needs_review`: `import` picks up the result Muse already made, `resend` queues it again, `dismiss` cancels it. Omit `resolution` for the safe default (import when possible, else resend). REST: `POST /v1/jobs/{id}/approve`. | `job_id`, `resolution` (`import`/`resend`/`dismiss`), `wait_seconds` |
| `muse_extend_video` | Make a Muse video longer step by step (only when `muse_status` lists `muse.video.extend`). Gain per step is not guaranteed. | `asset_id` or `conversation_id`, `mode` (`auto`/`directive`), `directive`, `times` (1–6) or `target_seconds` (15–60), `characters`, `pov_lock`, `execution_path`, `request_id`, `wait_seconds` |
| `muse_get_extend` | One extend chain: status, steps, latest output. | `chain_id`, `wait_seconds` |
| `muse_delete_output` | Move one output of one of your finished jobs to the PC's trash; the user can restore it there. The job stays in the history with that output `available: false`. Needs Muse4AI 2.1.0-beta.2 or newer. | `asset_id` |
| `muse_quota` | The rolling 24 h video-quota ledger: per account, videos produced inside the window, the budget (default 100/24 h), the estimated remaining, when the next slot frees and any `QUOTA_LIMIT` calibration. It estimates the Muse session's own built-in video-tool window — a different limit from the bridge account quota — and never blocks creation. No arguments = read every account; pass `account` + a correction to write (generate scope). REST: `GET /v1/quota`, `POST /v1/quota/adjust`. | read: — · write: `account`, `record` (`{count?, at?, note?}` — videos made outside the app), `set_used`, `budget` (int or null = default), `exhausted_until` (ISO/epoch ms, null clears), `note` |

Muse employees and their tasks (`employee_list`, `task_create`, `task_wait` and more) are in `employees.md`.

## Statuses

`queued` → `running` → `succeeded` | `failed` | `cancelled` | `needs_review`.

- `needs_review`: the app could not verify what happened to the send; the job's `error` says why it waits. Do not resubmit — resolve it with `muse_approve_job` (or leave it for the user in Muse4AI).
- `failed`: read `error.code` (see `troubleshooting.md`).

## REST equivalents

Base `http://127.0.0.1:47821/v1`, header `Authorization: Bearer msk_YOUR_KEY`. The full description is at `GET /v1/openapi.json` (no key needed).

| Endpoint | Use |
|---|---|
| `GET /v1/health` | Is the app running (no key). |
| `GET /v1/status` | Same as `muse_status`. |
| `GET /v1/quota` / `POST /v1/quota/adjust` | Same as `muse_quota`: read the ledger estimates / write a manual record or correction. |
| `POST /v1/jobs` / `GET /v1/jobs` | Create jobs (image, video, chat) / list your jobs. |
| `GET /v1/jobs/{id}` | One job, like `muse_get_job`. |
| `POST /v1/jobs/{id}/cancel` | Cancel. |
| `POST /v1/jobs/{id}/approve` | Same as `muse_approve_job`: resolve a `needs_review` job (`{ "resolution": "import" | "resend" | "dismiss" }`, body optional). |
| `POST /v1/references` | Upload an image or MP4 (raw bytes ≤ 20 MiB) to use as a reference or attachment. |
| `GET /v1/assets/{id}/content` | Download an output. |
| `DELETE /v1/assets/{id}` | Same as `muse_delete_output`: move one of your outputs to the PC's trash. |
| `/v1/employees`, `/v1/tasks`, `/v1/accounts` | Muse employees and tasks: see `employees.md`. |
