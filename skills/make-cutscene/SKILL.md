---
name: make-cutscene
description: Make a cutscene or trailer with reelwright, from a written idea to a finished clip. Use when the user wants a cutscene, an animated scene, an intro or a trailer, wants to redo a shot or change the style of one, or works in a folder with a reelwright.yaml.
---

You drive the `reel` CLI; the human owns the story, the money and the final eye. `reel llms` prints the complete reference (commands, file formats, adapters): run it once before writing any file. If `reel` is not on PATH, use `node <reelwright checkout>/src/cli/main.ts` in its place. `<reelwright>` below is that checkout.

Three rules hold in every step:

- **Free first.** Text, blocking, rehearsal and animatic cost nothing, so settle there everything they can settle.
- **Dry-run, then ask.** Before a paid step, run it with `--dry-run`, tell the human the cost, and wait for a yes. One yes can cover a stated budget; stay under it, and check `reel ledger` after each paid step.
- **Look before you pick.** Open every take you judge. A pick you made without looking is a guess: say so.

## 1. Agree on the brief

Settle with the human: what the viewer should understand at the end, length, where it will be shown, style, budget, who picks at the gates (them, or you with a report), and what must stay secret. Check that they have the rights to any portrait, voice or logo they give you. A real person needs a file in `consent/`.

Done when you can state all of it in a short paragraph and the human agrees.

## 2. Write the treatment

A numbered beat sheet in `docs/<name>-treatment.md`: per beat, its length, what is seen, what is said, and how it is made: generated talking shot, generated motion shot, still with a slow zoom, reused tail of another take, title card, or your own render (maps, UI and text are better rendered by code than generated). Use the beat ids as shot ids everywhere.

Give each generated shot ONE thing that happens. Keep lines short: about 2 to 2.5 words per second.

Done when the lengths add up to the target and the human approves the beats and every spoken line. Changing a line now is free; later it costs a line, a keyframe and a video.

## 3. Write the inputs and rehearse

1. `reel init` in a new folder, then write the style, cast, sets and scenes (one scene per set). Read [PROMPTING.md](PROMPTING.md) first: it lists the wordings that failed.
2. `reel validate`, then `reel review plan <scene>` and read the real prompts, not only your YAML.
3. Compose shots where placement matters with a blocking file and `reel block`: render, look, adjust, repeat.
4. `reel rehearse` runs the whole flow with placeholder media.
5. For a film made of several scenes, write the cut now (step 6) and run it with `--animatic`: missing shots become slates that show their `note`.

Done when validation passes, the animatic has the right rhythm, and the human has seen it.

## 4. Sheets and keyframes

Set the real adapters in `reelwright.yaml` (docs/pipelines.md in the checkout compares the stacks), then:

1. `reel generate sheets <scene>`, judge, pick. Take 3 for each character: every later shot copies the picked sheet, faults included.
2. `reel generate keyframes <scene>`, judge, pick. Take 2 each.

To judge many takes at once: `node <reelwright>/tools/takes.mjs /tmp/sheet.jpg <node> <node>...`, then open the image. Check identity against the sheet (face, hair, costume, number of eyes and fingers), who stands where, and stray people, text or borders. Compare neighbouring shots for left and right.

A keyframe costs a few cents and a video many times that, so fix a fault here: the video model keeps whatever the keyframe has.

Done when every keyframe is picked with a one-line reason and the human has approved the set.

## 5. Lines, videos and music

1. `reel generate lines <scene>`, then `videos`, then `music`. Start with one video take per shot; add takes only where one failed.
2. **Transcribe every talking take** (Whisper large-v3 or similar, with word timestamps) and compare it with the line: models drop, repeat and invent words. Transcribe the short clips, not the final mix.
3. Look at frames from the start, middle and end of each video: identity, hands, unwanted cuts, a mouth that moves without speech.
4. You may not be able to hear. Then choose music by its loudness curve, and tell the human exactly what they need to listen to.

Done when every line is word-exact and every video has been looked at.

## 6. Cut

- **One scene:** `reel review roughcut <scene>`, approval, `reel export <scene>`.
- **Several scenes, a trailer, a short version:** write `trailer/<id>.yaml` and run `node <reelwright>/tools/trailer.mjs trailer/<id>.yaml` from the project root. The format is documented at the top of that file. `--labels` burns in shot ids, so the human can say "b07 is too long".

```yaml
id: teaser
size: 1280x720
fps: 24
poster: b03+1.0
clips:
  - { id: title, card: "EVERY STORY", sub: "starts with a question", dur: 1.5, fadeIn: 0.3 }
  - { id: b02, still: "intro/keyframe:b02", dur: 2.0, zoom: { from: 1.0, to: 1.08 } }
  - { id: b03, video: "intro/video:b03", from: 0.35, dur: 3.6, audio: 2, note: "TALKING. she says the line" }
audio:
  - { node: "intro/music", at: 0, until: "b03", gain: -9, fadeOut: 0.5 }
```

Set `from` and `dur` of a talking clip from the word timestamps of the take you picked. A new take speaks at another pace: re-time every window it touches, including reused tails.

Done when you have watched frames across the whole cut, every line is complete in the mix, and nothing in the picture, the poster or the end card shows what must stay secret.

## 7. Hand over

Give the human the files, the total cost from `reel ledger`, what you could not check (sound above all), and anything you would redo. Commit the inputs, `picks.yaml` and `reelwright.lock.json`; the media stays in `.reelwright/`, so say that losing it means paying again. Write what worked and what failed in `docs/`, with the reason for each pick: the next style or language version starts from there.

Human feedback goes back to the earliest step that fixes it: timing and text in the cut (free), then the video, then the keyframe, then the sheet. Reopen only that node.
