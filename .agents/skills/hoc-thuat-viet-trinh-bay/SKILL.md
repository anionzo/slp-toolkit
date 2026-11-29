---
name: hoc-thuat-viet-trinh-bay
description: Vietnamese and bilingual academic writing, translation, citation and thesis formatting (văn phong học thuật, dịch thuật Anh–Việt/Việt–Anh, trích dẫn & tài liệu tham khảo IEEE/APA 7/Harvard/Vancouver/Chicago/quy ước Việt Nam/BibTeX/Zotero, trình bày luận văn/đề án/khóa luận/bài báo bằng Word hoặc LaTeX). Use when writing new academic prose, chuốt văn, rà lỗi tiếng Việt, fixing dịch lệch or machine translation, choosing whether to keep or translate field terminology, formatting numbers/capitalization/tables/figures, building or auditing reference lists, checking Thông tư 23/2021 formatting rules, or briefing an LLM/agent to polish or translate academic text.
---

# Academic writing, translation, citations and formatting (Vietnamese & bilingual)

A unified, tool-agnostic rule set for producing natural, precise Vietnamese and bilingual academic documents (luận văn, đề án, khóa luận, bài báo, báo cáo khoa học, đề cương) in Word or LaTeX. Read only the reference files needed for the current task.

## Routing table (`references/`)

### Writing style & language quality
| Task | Read |
|---|---|
| Write new prose, polish text, fix voice/hedging/self-praise | `references/giong-van.md` |
| Decide whether to keep an English term or translate it | `references/thuat-ngu.md` |
| Fix mistranslations, false friends, machine-translated Vietnamese | `references/dich-lech.md` |
| Capitalization, punctuation, numbers, units, abbreviations, figures/tables | `references/dinh-dang.md` |
| Structure by document type (thesis, đề án, paper, abstract) | `references/cau-truc.md` |
| Common Vietnamese grammar, word-choice and spelling errors | `references/loi-tieng-viet.md` |
| Bilingual academic phrase bank by function (VN↔EN) | `references/mau-cau.md` |
| Self-check / independent review checklist & report template | `references/kiem-tra.md` |
| Multi-pass LLM read-back-then-fix protocol & review prompts | `references/llm-tu-soat.md` |

### Academic translation (EN↔VI)
| Task | Read |
|---|---|
| Full translation principles, workflow, post-editing MT/LLMs, quality rubric | `references/dich-thuat.md` |
| Sentence transformations (passive, nominalization, long clauses, word order) | `references/chien-luoc-cau.md` |
| Field-specific terminology tables (stats, methods, econ, edu, biomed, law, IT) | `references/thuat-ngu-nganh.md` |
| Vietnamese academic-affairs terms, school names, proper names, titles | `references/hoc-vu-ten-rieng.md` |

### Citations & reference lists
| Task | Read |
|---|---|
| Core citation rules (when to cite, quote vs paraphrase, secondary citation, checklist) | `references/trich-dan.md` |
| Format details: IEEE, APA 7, Harvard, Vancouver, Chicago, ACM | `references/kieu-trich-dan.md` |
| Special sources: web, software, datasets, AI models, law, standards, patents | `references/loai-nguon.md` |
| Vietnamese conventions (sorting by language, Vietnamese names, `[số, tr.x]`) | `references/viet-nam.md` |
| Tools: BibTeX/biblatex, Zotero, Word reference manager | `references/cong-cu.md` |

### Document formatting (Word & LaTeX)
| Task | Read |
|---|---|
| Margins, fonts, spacing, numbering, cover, Word/LaTeX setup, luận văn vs đề án (TT 23/2021) | `references/trinh-bay-van-ban.md` |

*(For finding/verifying sources, literature reviews, proposals, experiments/results, papers, peer review, defense and AI ethics, use the companion skill `hoc-thuat-nghien-cuu`.)*

## Ten core writing rules
1. **One voice.** Pick one self-reference and keep it throughout: theses/đề án use "học viên" (or make the work the subject: "Đề án xây dựng…"); papers use "chúng tôi" or "nhóm tác giả". Declaration and acknowledgements use "Tôi".
2. **No self-praise, no flattery.** Drop "vượt trội", "hiệu quả cao", "đáng kể", "mạnh mẽ", "toàn diện", "tối ưu", "hiện đại", "đột phá" unless backed by a measurement. Replace with numbers or neutral description.
3. **Claim only what the evidence supports.** If measured, give the number; if not measured, state it once in the right place. Do not write "chứng minh" when evidence only "cho thấy".
4. **No repetition.** State each idea once. Collect limitations/scope in one section and refer back to it. Chapter conclusions are 2–4 sentences, not a recopy.
5. **Coherent sentences.** Aim for 15–30 words per sentence, linked with fitting connectives; avoid clipped runs, sprawling clauses and colloquialisms.
6. **Consistent terminology.** One concept, one name across the document. Keep standard English field terms when no established Vietnamese equivalent exists; never force literal translations.
7. **No mistranslation.** Preserve meaning and claim strength (may → có thể, suggest → gợi ý, show → cho thấy, prove → chứng minh). Check false friends (robust ≠ mạnh mẽ, significant ≠ đáng kể), redundant passives, stacked nominalizations and number formats.
8. **Vietnamese capitalization.** Capitalize only sentence starts and proper nouns; headings and captions use sentence case (no English Title Case).
9. **Never fabricate.** Do not invent figures, surveys, citations or names. Mark gaps explicitly (e.g., `% TODO: …`) and notify the writer.
10. **Polishing preserves content.** Keep numbers, citations, labels, figures, tables, formulas, code and structure intact.

## Core rules for formatting & citations
- **School/venue rules come first.** Always check the target university, journal or conference template before applying default values from `trinh-bay-van-ban.md` or `trich-dan.md`.
- **Two-way match for citations.** Every in-text citation must appear in the reference list and vice versa, in one consistent style; every source must be verified to exist (see `hoc-thuat-nghien-cuu` → `references/tim-va-kiem-nguon.md`).

## Workflows
- **Writing new text:** outline (`cau-truc.md`) → fix glossary (`thuat-ngu.md`) → draft (`giong-van.md`) → self-check (`kiem-tra.md`).
- **Polishing an existing document:** skim whole text for voice/terms/repetition → lock one voice & glossary → edit section by section (following `llm-tu-soat.md` inventory + read-back passes when an AI agent edits) → verify (`kiem-tra.md`).
- **Translating:** read full source & build glossary → draft by meaning (`dich-thuat.md`, `chien-luoc-cau.md`) → bilingual accuracy check → monolingual naturalness read → back-translate key claims.

## Safe file editing (LaTeX)
Edit `.tex` and `.bib` with direct file-editing tools. Avoid shell heredocs or string-replacement scripts on text containing `\`: sequences like `\f`, `\b`, `\a`, `\t` can silently turn into control characters (`\footnotesize` → `ootnotesize`). After editing, verify no control characters crept in: `grep -nP '[\x00-\x08\x0B\x0C\x0E-\x1F]' *.tex`.
