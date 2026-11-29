---
name: hoc-thuat-nghien-cuu
description: End-to-end academic research workflow, publishing and integrity (tìm và kiểm nguồn, chống trích dẫn bịa, tổng quan tài liệu & SLR/PRISMA/Kitchenham, đề cương nghiên cứu & thuyết minh đề tài, báo cáo thực nghiệm/thống kê/LLM-as-a-judge/chuẩn báo cáo, viết & nộp bài báo khoa học, trả lời phản biện, viết nhận xét phản biện, bảo vệ luận văn/đề án & slide, đạo đức và khai báo sử dụng AI tạo sinh). Use at any stage from proposal and literature search through experiments, paper writing, peer review, defense, or checking AI-use policies.
---

# Academic research lifecycle, publishing and integrity

A unified, tool-agnostic guide covering the scientific research workflow from source verification and proposal design to experiments, publication, peer review, defense and responsible AI use. Read only the reference files needed for the current stage.

## Routing table (`references/`)

| Stage / Task | Read |
|---|---|
| Find sources (Scholar, OpenAlex, Crossref, arXiv, DBLP, VJOL), verify DOIs, detect AI-hallucinated citations, check predatory venues/retractions, similarity/plagiarism | `references/tim-va-kiem-nguon.md` |
| Plan & write a literature review (narrative, scoping, mapping), synthesis matrix, research gap | `references/tong-quan-tai-lieu.md` |
| Systematic literature review details: PICO/PICOC, PRISMA 2020 flow, Kitchenham phases, snowballing, quality appraisal | `references/slr.md` |
| Research proposals (đề cương luận văn/đề án, thuyết minh đề tài, grants), title, objectives alignment | `references/de-cuong-nghien-cuu.md` |
| Experiments, statistics, tables, charts, LLM-as-a-judge, error analysis, threats to validity, reproducibility | `references/bao-cao-ket-qua.md` |
| Reporting guidelines & checklists (CONSORT, PRISMA, TRIPOD+AI, STROBE, NeurIPS/ACL/ACM checklists) | `references/chuan-bao-cao.md` |
| Scientific papers: venue choice, IMRaD, extracting from thesis, double-blind, cover letter, response to reviewers, camera-ready | `references/bai-bao-khoa-hoc.md` |
| Peer review & thesis review reports (nhận xét phản biện): COPE ethics, rubric, tone, structure | `references/phan-bien-khoa-hoc.md` |
| Thesis/project defense (bảo vệ luận văn/đề án, TT 23/2021), slide deck, rehearsal, Q&A, post-defense revision | `references/bao-ve-luan-van.md` |
| Responsible generative AI use: publisher/university policies, disclosure locations & templates (VN/EN), confidentiality | `references/ai-trong-hoc-thuat.md` |

*(For Vietnamese academic writing style, translation, citation formatting and Word/LaTeX thesis layout, use the companion skill `hoc-thuat-viet-trinh-bay`.)*

## Core non-negotiable principles
1. **Never cite what you cannot verify.** Every reference must be confirmed against an independent source (DOI/Crossref, DBLP, OpenAlex, publisher, VJOL). Never let an LLM fabricate DOIs, pages or metadata.
2. **Traceable alignment.** Every research gap must lead to an objective → research question → method → evaluation criterion → chapter/section. Check this alignment before writing or submitting.
3. **Every number traces to raw data; conclusions never exceed evidence.** State `n` with proportions, spread with means, exact p-values and effect sizes for comparisons. Unmeasured objectives are reported as unmeasured, never inferred.
4. **Synthesise by theme, never list paper by paper.** A literature review groups approaches, compares them on explicit criteria and establishes a specific, evidence-backed gap.
5. **Venue and school rules override defaults.** Always read the target school's regulations (or journal/conference guidelines) for templates, page limits, similarity thresholds, double-blind rules and AI policies.
6. **Integrity and confidentiality.**
   - Generative AI is never an author; humans remain accountable for all text, code, data, figures and citations.
   - Disclose substantive AI use where the venue/university requires it, and keep a prompt/output log.
   - Reviewers and committee members must never upload confidential manuscripts or unpublished theses into public AI tools (COPE guidelines).
   - Never fabricate or manipulate research figures, data or results; never paraphrase to evade plagiarism detectors without proper citation.
