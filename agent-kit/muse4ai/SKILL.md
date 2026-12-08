---
name: muse4ai
description: Create images, short videos and answers with Meta Muse through Muse4AI, a free app that runs on the user's own PC and Muse accounts, and give tasks to Muse employees (persistent identities with their own memory and skills). Use when the user asks to generate or edit an image or video, make B-roll, storyboards, product shots or lesson visuals, ask Muse a question, or hand work to a Muse employee by name, and a "muse4ai" MCP server (tools muse_status, muse_generate, muse_chat, muse_get_job, employee_list, task_create, task_wait) or the Muse4AI REST API is available.
---

# Muse4AI

Muse4AI is a bridge: you (the agent) send a request, Muse4AI runs it in the user's own Muse account on their own PC, and you get the files back. It is a non-commercial, open-source research project and is not affiliated with Meta. Every generation uses the user's Muse usage limit, so be deliberate.

## Before the first request

1. Call `muse_status`. It tells you which kinds are enabled (image, image edit, video, video from image), how many accounts are ready, each account's usage limit, and your key's unfinished jobs.
2. If no account is ready, stop and tell the user to open Muse4AI › Accounts. Do not retry in a loop.
3. If the MCP tools are missing, the server is not connected: see `references/setup.md`.

## Make an image or a video

1. Write a clear prompt (subject, setting, light, style, aspect if it matters). Any language works.
2. Call `muse_generate` with `kind` (`image` or `video`), `prompt` and a **unique `request_id`** (for example `img-2026-11-02-01`). Reusing the same `request_id` with the same input returns the same jobs instead of creating new ones — use that when you retry after a network error.
3. Wait with `muse_get_job` and `wait_seconds` (up to 50) until `status` is `succeeded`, `failed`, `cancelled` or `needs_review`. Images take about 30–90 seconds; videos take several minutes.
4. Give the user the `download_url` of each output (links stay valid for 60 minutes) and save files they asked for.

Muse videos are short clips (about 8–10 seconds, 1280×720). For a longer piece, plan several clips and let the user (or a tool such as Remotion or CapCut) assemble them. Never promise a long seamless video or perfect character consistency.

## Use a reference image or video

- Your own earlier output: `reference_asset_id`.
- A file the user gives you: upload it with `POST /v1/references` (REST) and pass `reference_id`, or pass `reference_image_base64` (PNG/JPEG/WEBP ≤ 8 MB).
- Several references together: `reference_ids` (one MP4 at most).
- Video editing uses `kind: "video"` with an MP4 reference and an editing prompt; it can take up to 25 minutes.

## Choosing the execution path

Every generation is sent one of two ways: the direct channel (`http`) or the Muse web page (`ui`). By default the account's own setting decides. Pass `execution_path: "http"` or `"ui"` to `muse_generate` (or `POST /v1/jobs`) to pin a job to one path: it is never silently sent on the other. A demanded path that cannot take the job at all is refused at creation (`capability_unavailable`); if the direct channel is switched off in the app while a demanded-`http` job waits, the job fails with the reason on its record instead of falling back to the page. Prefer `"http"` when a job must not park in `needs_review` (a page-path outcome); the job view reports both the demand (`execution_path`) and the path actually used (`path`).

## First/last-frame video (start/end frame transition)

To make a video that starts on one exact picture and ends on another, upload both pictures with `POST /v1/references` and pass them to `muse_generate` as `first_frame_id` and `last_frame_id` (both, `kind: "video"`, and no other reference field). The job's `mode` becomes `frames`: the two frames keep their roles end to end and Muse is directed to start exactly on the first and end exactly on the last, interpolating between them. Never pass the two frames through `reference_ids` for this — as a reference group they carry no roles and the closing frame is not landed on. Add `duration_seconds` (2–40) to state the wanted length; it is written into the message to Muse, which still decides the final length. The same applies to `aspect_ratio` (video only: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `3:2`, `2:3`): it is written into the message as the wanted shape — there is no structured size input, so without it Muse's default size (704×1248) comes back, and even with it Muse makes the final call.

To control WHO appears in a video, pass `characters` (video only, up to 4): each entry is `{ name, reference_id?, appearance? }`. A character with a `reference_id` (an uploaded image) has that picture attached after the job's own references — after the two frames in frames mode — in array order, and the message names them by that attachment position with their rule (default: whenever this character appears it must be this exact person). A character without a picture is a words-only rule — the way to keep someone off screen, e.g. `{ name: "小柯", appearance: "voice only, never on screen" }` (a picture-less character must carry an `appearance`). One picture cannot serve two characters or double as a frame/reference. Add `pov_lock: true` for first-person discipline: the message states the camera is the protagonist's eyes, their body and face never appear, no third-person cut, nobody else on screen. Both are template-layer directives like `duration_seconds`: they guarantee the roles and rules are stated explicitly and never dropped, not that Muse never breaks them.

## Ask Muse a question or get files back

Call `muse_chat` with the `prompt` (sent verbatim), optional `attachments`, and a unique `request_id`. You get Muse's answer text exactly as Muse wrote it, any files it attached, and a `conversation_id` you can pass next time to continue the same conversation. Muse4AI does not check facts: verify important claims yourself. All jobs on one Muse account share that account's Muse memory.

## Give a task to a Muse employee

Muse4AI 2.1 and later can hold Muse employees: each is a persistent identity with its own memory, skills and files, working on one of the user's Muse accounts at a time. If `employee_list` is among your tools, the user has them.

1. Call `employee_list` and choose the employee by its `description`. Address it by its `handle` (for example `scriptwriter`) — never by an account.
2. Call `task_create` with `employee`, `prompt` and a **unique `request_id`**. You get a task code such as `V-0012` in `task.id`. If the call is cut off, send exactly the same call with the same `request_id`: you get the same task back and nothing is sent to Muse twice.
3. Wait with `task_wait` and the task code (50 seconds by default, 120 at most) until `status` is `done`, `failed` or `cancelled`. `timed_out: true` is not an error: call `task_wait` again with the same code.
4. Read `task.result.text` (Muse's answer exactly as written) and `task.result.files`. Continue a task that is done with `task_reply`.

Never create a second task because the first is slow, is `waiting_account` or failed, and never call `task_rerun` on your own: tell the user and ask first. After an employee changes account its earlier Muse conversation does not move with it; a follow-up then starts a new conversation with a short summary. Details, permissions and REST routes: `references/employees.md`.

## Rules that protect the user

- Never resubmit a job whose status is `needs_review` or `running`. `needs_review` means the app could not verify the send's outcome; the job's `error` says why. Resolve it with `muse_approve_job` (`import` = pick up what Muse already made, `resend` = queue it again, `dismiss` = cancel it) or leave it for the user — never by sending the same job again.
- Retry a `failed` job only when `error.code` is `PRE_SUBMIT_TRANSIENT` or `PROXY_FAILED`, or once after a few minutes for `PROVIDER_ERROR`.
- Do not loop generations or create large batches without the user's go-ahead; check usage in `muse_status` first.
- Use `muse_extend_video` only if `muse_status` lists the `muse.video.extend` capability, and explain that the length gained per step is not guaranteed.
- Switching an employee to another account gives no extra usage beyond what Muse sets for each account. Work only on accounts that are the user's own and follow Muse's terms.
- Never put the API key in a URL, a file you share, or your reply.

## More detail

- `references/setup.md` — connect Claude Code, Codex, Cursor and others; local vs public address.
- `references/tools.md` — every image, video and chat tool and its fields.
- `references/employees.md` — Muse employees and tasks: tools, REST routes, permissions, limits and examples.
- `references/workflows.md` — ready recipes (affiliate clip, lesson visuals, B-roll for Remotion, product photos, storyboard).
- `references/troubleshooting.md` — what each error means and what to do.
