# Hack-mas submission form (SENT)

Status: **SENT on 2026-12-26 at 17:08 BRT**, once, with exactly the values below. The form answered: "A sua resposta foi registada." Prizes are announced by email between 4 and 7 January 2027.

- Form: "Hackmas: submit your agent", https://docs.google.com/forms/d/e/1FAIpQLSfyfa0GMCBakU0rt54H54aFKYaVroS7R0yL96fNtbItREuRxg/viewform (linked from https://fly.io/hackmas/, read on 2026-12-26).
- Deadline, from the form: "Submissions are due by 11:59 PM Pacific on January 1" (04:59 BRT on 2 January 2027). Internal target: 31 December.
- Field labels below are copied from the form, in its order. `*` means required.

Before sending, all three must be true:

1. https://github.com/Joao-Pedro-AI-Visionary/farol answers 200 without login (on 2026-12-26 16:53 BRT: 404).
2. The live view below answers 200 without login (on 2026-12-26 16:51 BRT: 200, with `/break` 404).
3. The social post from `docs/social-post.md` is published and its link is pasted in field 9.

---

**1. Your name \***

    João Pedro Teixeira Rocha

(Confirm the spelling. The commits are signed `Jpdev`.)

**2. Email address \***

    dev.jp.991@gmail.com

(The personal address on the commits. Never the work address.)

**3. The email on your Fly.io account, if it's different from the one above**

    [owner: fill in only if the Fly.io account uses another address]

**4. What is your agent called? \***

    Farol

**5. What does your agent do? A sentence or two is perfect. \***

    Farol is a personal agent on a Fly.io Sprite that guards a real daily AI-news video pipeline: after each collection it wakes on a Sprite automation, diagnoses a collector stall versus a scoring stall with a decision table in code (the model never decides), repairs a stalled scoring queue behind a Sprite checkpoint, and verifies the repair or rolls back and calls a human. It remembers incidents in Pinecone, archives every run to Box, reads the brief aloud with Deepgram, grades its own call the next day in a public control room, and never publishes anything.

(Two sentences. It follows the build plan v3 description, corrected to what the agent actually does: two wake-ups a day, 45 minutes after each collection, instead of "the 5 a.m. failure mode".)

**6. Which Sprites connector (or connectors) did you use? \***

    Custom API (the pipeline's admin API: reads the scoring queue and is the repair itself), Pinecone (incident memory, recurrence and story dedupe), Box (audit archive of every run), Deepgram (the audio brief). Plus native Sprite automations and Sprite checkpoints.

**7. Link to your code (public github repo) \***

    https://github.com/Joao-Pedro-AI-Visionary/farol

**8. Link to your demo (tell your agent to make the url public) \***

    https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app

(The form asks for the agent's public URL. This is the read-only view, a separate Sprite service with no action routes. The private room with break-it-now stays behind Sprite sign-in. The video is on the social post and in the repository as `demo.mp4`.)

**9. Link to your post on X, Bluesky, LinkedIn, or Reddit (the one where you tagged @flydotio) \***

    https://x.com/devjp991/status/2136914957619093944

**10. Is there anything else you'd like the judges to know?**

    The control room is the proof: every run shows each check with its evidence and threshold, the decision-table row that fired, the path each connector leg took (connector or labeled stand-in, with the reason), the brief, the audio and the Box archive. The video is a real break-it-now repair (run sample-20261226T194359Z-70b9, Sprite checkpoint v11), unedited except the 60 s queue sample, played at 6x and labeled. Honest limits, also in the README: every repair so far ran on a labeled simulator behind real Sprite checkpoints, because the production queue was healthy on every live run and live writes stay off until a person turns them on. Built in the Hack-mas window with Claude Code.
