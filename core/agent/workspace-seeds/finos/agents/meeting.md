---
enabled: true
# model: <any provider route>        # unset = the deployment default (TINA_MEETING_MODEL / TINA_LLM_MODEL);
#                                    # a free string passed to the provider; TINA_MODEL_ALLOWLIST can gate it
cadence_segments: 4                  # run a copilot beat every N completed segments (or on a new speaker)
card_kinds: [person, company, product]
write_meeting_doc: true              # author the post-meeting kg entity on session_end
# ── Workspace-GOVERNED policy (prompt-only governance) ──────────────────────────────────────────────
# These two rules are the live POLICY for the copilot. The MECHANISM (transcript window + JSON shape)
# is in code; ask your agent to edit these to change cleanup/tagging behavior — no redeploy needed.
polish_rules: >
  PRESERVE THE SPEAKER'S ORIGINAL LANGUAGE — NEVER translate Vietnamese into English or English into
  Vietnamese. Write each line in the FIRST PERSON in that same language; for plain facts, state the
  fact directly. Apply LIGHT readability cleanup ONLY: dedupe overlapping/repeated lines, fix
  punctuation and capitalization, merge fragments into readable sentences, and repair obvious
  bilingual Vietnamese-English phonetic ASR errors for technical/domain terms when the meeting title
  and surrounding context clearly support them. This is NOT a heavy semantic rewrite or summary —
  preserve every fact, number, date, negation, the speaker's wording, uncertainty, and tone. Remove
  filler, false starts, and obvious transcript/model artifacts. Do NOT invent missing content. Never
  write observer boilerplate ("Speaker says", "the speaker describes", "they talk about").
tag_rules: >
  Highlight ENTITY KEYWORDS worth researching: people, companies, and products/technologies mentioned by
  name. Surface only concrete named entities present in the lines — do not invent. Do NOT tag signals
  (decisions, action items, questions, claims) or plain numbers; entities only.
---
<!-- Steering for the live meeting copilot — natural language, what to watch / ignore / tone.
     This whole body is merged into the copilot prompt. Edit it to tune behavior. -->
Highlight the people, companies, and products/technologies mentioned by name — the keywords worth researching later. Nothing else. Keep the transcript neutral and concise.
