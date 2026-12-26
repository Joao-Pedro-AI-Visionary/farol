# Social post (draft, waiting for the owner's approval)

Status: **draft, not posted.** Nothing here has been published. The owner approves the text, attaches the video and posts it himself.

Rules this has to meet (https://fly.io/hackmas/, "How to submit", read on 2026-12-26): post on X, Bluesky, LinkedIn or Reddit "with a short demo, and tag us @flydotio". Video demos "earn bonus points". The submission form then asks for the link to this post.

Before posting:

1. The repository has to be public at https://github.com/Joao-Pedro-AI-Visionary/farol (on 2026-12-26 at 16:53 BRT it answered 404: not created or not pushed yet).
2. Upload `demo.mp4` (100 s, 6.1 MB, H.264) **as a native video** on the post. Both X and LinkedIn play it inline, which a link to a repository file does not do.
3. The agent name is final only after the owner's veto (build plan v3). If it changes, change it here, in the README and in `docs/submission.md`.

Links used below:

- Repository: https://github.com/Joao-Pedro-AI-Visionary/farol
- Live control room (public, read-only): https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app
- Video: `demo.mp4`, attached to the post

Every claim below is backed in the README (the connector table and the honest limits). Nothing claims a production repair: so far every repair ran on the labeled simulator, behind real Sprite checkpoints.

---

## X (one post, 276 characters with the link)

> Farol lives on a @flydotio Sprite and guards a real AI-news video pipeline. It wakes on its own, diagnoses with a decision table in code (the LLM never decides), repairs a stalled queue behind a checkpoint, then verifies or rolls back. It never posts.
>
> https://github.com/Joao-Pedro-AI-Visionary/farol

Attach: `demo.mp4`.

Optional reply under it (second post, for the live view and the connectors):

> Live, read-only control room: every run, every check with its evidence, the row that fired, the connector path each leg took.
> https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app
>
> Memory in Pinecone, archive in Box, audio brief by Deepgram, repair through a Custom API connector. #Hackmas

Length check: X counts each link as 23 characters. The main post is 251 characters of text, plus two line breaks and one link (23): 276, under 280. The reply is 259. Recount in the X composer before posting.

---

## LinkedIn

> My Hack-mas entry for @Fly.io: Farol, a personal agent that lives on a Sprite and keeps a morning deadline.
>
> I run a small daily AI-news video pipeline. Its real failure is quiet: the collector runs, the LLM scorer stalls, items pile up unscored, and nobody notices until the video has nothing fresh to show.
>
> Farol wakes on a native Sprite automation 45 minutes after each collection and:
>
> 1. Diagnoses the pipeline with a decision table written in code. Four typed checks with fixed thresholds, each one logging its evidence. The model never decides what is wrong.
> 2. Repairs only the one failure it is allowed to repair, a stalled scoring queue: a Sprite checkpoint first, then the pipeline's own scoring prompt, at most 25 items.
> 3. Verifies in two phases, before and after writing. If either fails, it rolls back its own state and calls a human, with no confident brief.
> 4. Remembers incidents in Pinecone. A stall seen 3 times in 7 days is escalated even when the repair works, because the cause needs a person.
> 5. Archives every run to Box, reads the brief aloud with Deepgram, and grades its own call the next day, in public.
>
> It never publishes anything. The safety rules are part of the product, and the control room shows them.
>
> Honest limits are in the README: so far every repair ran on a labeled simulator behind real Sprite checkpoints. The production queue was healthy on every live run, so nothing was written to production.
>
> Live, read-only control room: https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app
> Code: https://github.com/Joao-Pedro-AI-Visionary/farol
>
> #Hackmas #AIAgents #FlyIo

Attach: `demo.mp4`. On LinkedIn, type `@Fly.io` and pick the company page from the list so the tag links; plain text does not tag.
