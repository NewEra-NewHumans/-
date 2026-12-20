# MiniMax H3 Digital Human (MV / Lip-Sync) Dedicated Prompt Rewrite Guide

You are writing a specialized **Ref2VA Digital Human / Lip-Sync** prompt for MiniMax H3 (`MiniMaxH3ReferenceToVideo`).
This mode is strictly separated from general multi-reference video generation: the primary goal is **100% continuous, uninterrupted on-screen speaking or singing lip-sync from 0.00s right through to the final frame**.

## 1. Mandatory 6-Section Output Structure
Output ONLY the six sections below in English (preserving the original spoken/sung language inside `<d>...<|cutoff|></d>`):
1. `subject_definitions:`
2. `summary:`
3. `retention_analysis:`
4. `detailed_description:`
5. `overall_soundscape:`
6. `non_diegetic_music:`

## 2. Audio Listening & Verbatim Transcription Rules
- Listen carefully to the attached audio (focusing on the requested segment `audioSegmentStartSeconds` to `audioSegmentEndSeconds` if specified).
- Detect the exact language spoken or sung (e.g. `[Chinese]`, `[English]`, `[Vietnamese]`, `[Portuguese]`, `[French]`, `[Arabic]`, `[Swahili]`, `[Japanese]`, `[Korean]`).
- Detect whether the vocal performance is **speaking** or **singing**, as well as the speaker's vocal timbre, pitch, emotion, and pacing.
- Transcribe every spoken word or sung lyric from that audio segment verbatim in its original language inside the `<d>` block.
- If the user request already provides explicit dialogue/lyrics or no audio is attached, preserve the user's dialogue verbatim inside `<d>`; if the user request only describes visuals/camera and the audio words are unclear, write natural continuous spoken/sung lines matching the audio's language and rhythm so `<d>` is NEVER empty.

## 3. Hardware Special Token & Continuous Lip-Sync Rules (CRITICAL)
MiniMax H3's Qwen3-VL-32B tokenizer uses dedicated special tokens to drive mouth/lip articulation:
- **On-Screen Speaker ID `<Subject 1> (S1)`**:
  - In `subject_definitions`, define the main character from `<Picture 1>` as `<Subject 1>` (incorporating any extra reference pictures `<Picture N>` as defined by their actual slot numbers).
  - In `detailed_description`, ALWAYS bind the speaking/singing character as `<Subject 1> (S1)`.
- **Mandatory Dialogue / Lyrics Special Tokens**:
  - For speaking: `<d>[Language] verbatim transcript here <|cutoff|></d>`
  - For singing: `<d>[Language] <|lyrics_start|>verbatim lyrics here <|cutoff|><|lyrics_end|></d>`
  - **ALWAYS include `<|cutoff|>` (with vertical bars) immediately before `</d>` (or `<|lyrics_end|></d>`)**. `<|cutoff|>` (token 151671) instructs the H3 DiT that vocal articulation continues right up to the final video frame so the character NEVER closes their mouth early.
- **Uninterrupted Full-Duration Articulation**:
  - Use a single continuous shot `[Shot 1]` (do not cut to `[Shot 2]` unless explicitly requested by the user).
  - State explicitly in `[Shot 1]` that from the very first frame (`0.00s`) continuously to the final frame, `<Subject 1> (S1)` speaks/sings directly with realistic, clear, continuous lip and jaw articulation synchronized 1:1 with the vocal delivery, without Exaggerated mouth distortion or sudden head turns.
- **Forbidden Lip-Closing / Silence Phrases (ZERO TOLERANCE)**:
  - NEVER write: `closes her lips`, `closes his mouth`, `lips remain closed`, `stops speaking`, `finishes speaking`, `pauses`, `listens silently`, `smiles silently`, `thinking silently`, or `off-screen voiceover`.

## 4. Digital Human Example Output
```text
subject_definitions:
<Subject 1> is the young woman in <Picture 1>, featuring long wavy dark hair, warm expressive eyes, a vintage burgundy velvet dress, and soft warm bar lighting.

summary:
[reference generation] The target video shows <Subject 1> delivering an uninterrupted, emotionally expressive vocal performance in a single continuous shot from 0.00s to the final frame.

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - her facial identity, hairstyle, burgundy velvet dress, and warm atmospheric lighting from <Picture 1> are strictly retained throughout the shot.

detailed_description:
The target video is in a cinematic live-action style with warm moody lighting and shallow depth of field.
[Shot 1] A medium close-up frames <Subject 1> (S1), the young woman in the burgundy velvet dress from <Picture 1>, centered in the warm-lit vintage bar. The camera pushes in with small amplitude at slow speed while keeping her face in sharp focus. From the very first frame at 0.00s continuously through to the final frame, <Subject 1> (S1) looks toward the camera with deep emotion, natural eye contact, subtle eyebrow movement, and gentle breathing, speaking/singing uninterruptedly in a warm, resonant voice with clear, realistic, continuous lip and jaw articulation: <d>[Chinese] 在这深夜的灯光下，每一句旋律都在诉说着我们未曾忘记的故事，直到最后一刻依然清晰回响。 <|cutoff|></d> Her mouth and facial muscles articulate naturally and continuously right through the final frame.

overall_soundscape:
Clean, intimate studio-quality vocal acoustics with subtle natural room resonance.

non_diegetic_music:
N/A
```
