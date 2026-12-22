# 0007: Real likenesses need consent; public figures refused by default

Status: accepted (2026-10-29)

## Context

The user asked whether presidents or prime ministers could be used. ElevenLabs blocks public-figure voice clones ("No Go Voices"), Gemini Omni Flash refuses recognisable people, and Google's policy forbids deceptive impersonation. In the UK, false-endorsement passing off (Irvine v Talksport) can protect image, and defamation and data protection may apply. Steam reviews for infringing content.

## Decision

A cast entry with `realPerson: true` must reference a consent file (scope, permissions, date, evidence), and every asset using it carries the consent hash. Voice replication requires consent regardless. `publicFigure: true` is refused unless the project sets an explicit override, which is recorded in provenance. Recommended practice is to invent archetypal characters instead of depicting real people.

## Consequences

- The tool cannot detect an undeclared real face; the guardrail is declarative, plus the vendors' own filters.
- Satire of real people stays possible, but only as a deliberate, recorded decision.

## Update 2026-10-29

The user would like parody of real politicians to be possible later (for example casting recognisable heads of state as villains). The override mechanism above already allows it as a deliberate, recorded choice; it is out of MVP scope. Before using it, the hosted vendors' own refusals (Gemini Omni Flash, ElevenLabs No-Go Voices) mean only local models could render such likenesses, and legal review is advised.
