# Troubleshooting

| What you see | What it means | What to do |
|---|---|---|
| Unauthorized / 401 | Key missing or wrong | Ask the user to check the key in Settings › API & agent (create a new one if needed). |
| Connection refused / timeout | Muse4AI closed, API server off, wrong port, or a cloud agent using `127.0.0.1` | Ask the user to open Muse4AI, turn the API server on, or use the public address from Remote access. |
| `capability_unavailable` | That kind (for example video from image) is not enabled now | Call `muse_status` and pick an enabled kind. |
| No account ready | Accounts need sign-in, are busy, or paused | Tell the user to open Muse4AI › Accounts. Do not retry in a loop. |
| `needs_review` | The app could not prove the result; a person must check | Stop. Ask the user to review it in Muse4AI. Never resubmit. |
| `failed` with `PRE_SUBMIT_TRANSIENT` or `PROXY_FAILED` | Nothing reached Muse | Safe to retry with the same `request_id`. |
| `failed` with `PROVIDER_ERROR` | Muse reported a technical failure | Retry once after a few minutes. |
| Usage limit reached | The account has no generations left now | Tell the user; wait for the reset shown in `muse_status`. |
| `failed` with `QUOTA_LIMIT`, or a create refused with 429 `quota_exhausted` | Muse confirmed the limit (in a session reply, or the Usage snapshot shows nothing left) — not a content refusal | Do not retry in a loop and do not resubmit with different wording: no wording fixes an empty quota. `muse_status` shows each account's `quota_exhausted` + `quota_source` and `waiting_until` (when the block lifts); the 429 also carries `retry_after`. Send again only after that time, or when another account is not exhausted. |
| Planning a batch and want to know roughly how many videos are left | The session's built-in video tool has its own rolling 24 h window (about 100 videos per account) that the bridge quota does not show | Check `video_quota` in `muse_status` (or `muse_quota` / `GET /v1/quota`) before the batch: `remaining` is the ledger's estimate, `next_free_at` when the next slot frees, `exhausted_until` while a real `QUOTA_LIMIT` reply has zeroed the estimate. It is an estimate for planning, not a promise — a `QUOTA_LIMIT` can still land. If videos were produced outside the app, correct the ledger with `muse_quota` (`record` / `set_used`). |
| `conversation_busy` | Another turn is still open in that conversation | Wait for it; do not retry in a loop. |
| `source_not_extendable` | That video has no Muse conversation the app can continue (made before sources were saved, its account was removed, or a newer video now ends the conversation) | Read `detail` to the user; extend the newest video of that conversation or make a new one. Do not retry. |
| `capability_unavailable` on extend | The video's account runs on a path that cannot reach its conversation (an HTTP-made video needs Auto or HTTP; a page-made one needs Auto or UI) | Ask the user to set that account to Auto in Muse4AI › Accounts, then send once more with a new `request_id`. |
| Video shorter than expected | Muse clips are about 8–10 seconds | Plan several clips and assemble them. |
| Download link expired | Links last 60 minutes | Call `muse_get_job` again for fresh links. |
| Task stays `waiting_account` | The employee's Muse account is signed out, out of usage or not attached | Tell the user to sign it in again or switch the employee to another account in Muse4AI › Employees. The task then runs by itself. Never assign it a second time. |
| `idempotency_conflict` | The `request_id` was already used for a different assignment | Use a new `request_id` for new work; reuse one only to repeat the very same call. |
| `employee_busy` | The employee is changing account | Wait the seconds in `Retry-After`, then send the same call again. |
| `insufficient_scope` | The key's permission is too low for that employee or task call | Tell the user which permission is needed (see `employees.md`); do not try other tools to get around it. |
| A task code answers `not_found` | The task was given by another key, or the code is wrong | Use the code `task_create` returned to you. Do not guess codes. |
| Task `failed` after it was sent | Muse may already have answered | Ask the user before `task_rerun`; a second answer uses usage again. |
