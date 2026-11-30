---
name: pdf-read
description: >
  Read sections of large, complex-layout PDF books (rulebooks, manuals, setting
  books with columns, sidebars and art) and turn them into clean Markdown that is
  cached for reuse. Finds a section through the PDF's outline or full-text search,
  pairs pdftotext with page renders to fix scrambled sidebars and column order,
  and gives printed page labels. Use when asked to look something up in, quote,
  or extract a section of a long book-like PDF, or when another skill hands over
  a book alias for pdf-read. Not for short or simple PDFs, forms, or making or
  editing PDFs.
argument-hint: "<book> [section or search term]"
---

# PDF Read

`pdf-read` (on `PATH`, from `bin/pdf-read`) does the mechanical work: it copies
the book into a cache, indexes it once, and serves its outline, search, page
text and page renders. You do the part a script can't: read the renders, put
the text back in reading order, and write the clean Markdown.

The book text is usually licensed to the user. It lives only in the cache,
which ignores itself in git. Never copy book text, page renders or cleaned
sections into a repo, a commit, a ticket or an artifact unless the user asks
for that specific excerpt to go there.

## Commands

```bash
pdf-read info    <book>                        # pages, outline size, labels, repeated lines, cached sections
pdf-read toc     <book> [term]                 # outline entries with PDF page ranges and labels
pdf-read search  <book> <term> [--regex] [--limit N]
pdf-read pages   <book> <from> [to] [--label]  # reading text, one ===== block per page
pdf-read render  <book> <from> [to] [--label] [--dpi N]   # PNG paths, default 60 dpi
pdf-read section list|get|path <book> [slug]
pdf-read section put <book> <slug> <file>
```

`<book>` is a PDF path or an alias from the config file (`--config` or
`$PDF_READ_CONFIG`). A wrapper skill for a set of books normally sets the
config, which carries each book's path and its strip patterns (watermarks,
running headers), and `$PDF_READ_CACHE`. Use what the wrapper gives you; don't
invent strip patterns or cache paths.

Pages are 1-based PDF pages. `--label` takes printed labels instead: real PDF
labels where the book has them (`B12`), otherwise the footer number pdf-read
read off the page (`12`). A `?` label means none was found for that page.

The first command on a book indexes it (a few seconds). It re-indexes by
itself when the source file or the strip patterns change. If it says the file
is a cloud placeholder that is not downloaded, tell the user: they need to make
it available offline, or the command must run outside the sandbox.

## Finding the section

1. Check the cache first: `pdf-read section list <book>`. If the section is
   there, `section get` it and skip to answering.
2. `pdf-read toc <book> <term>` when the book has an outline. An entry's range
   runs to the page before the next entry at its level or above.
3. No outline, or the outline doesn't name it: `pdf-read search <book> <term>`.
   Each hit shows the page, its label and the outline section it falls in. Try
   a second wording before concluding it isn't there.
4. A short file (under about 20 pages) with no outline: just read all of it.

For a quick factual lookup you can answer from `pages` output alone when the
passage you need is plain body text. Do the full cleaning below when the user
wants the section itself, when you will quote it, or when the text is in a
sidebar, table or list.

## Cleaning a section

Keep each cleaning pass to about 10 to 15 pages: every page costs a render
read, and a whole chapter (often 100+ pages) would fill the context. Use the
deepest outline entry that covers the question. When an entry runs longer,
clean its sub-entries one at a time, each under its own slug, and only the
ones the question needs. For a lookup found by `search`, clean the hit pages
plus one page either side.

1. `pdf-read pages <book> <from> <to>` for the text.
2. `pdf-read render <book> <from> <to>` and read every PNG with the Read tool,
   not only the pages marked `[suspect: ...]`. pdftotext has two failure modes:
   narrow sidebars spliced mid-word ("hen the river flo"), which the suspect
   flag catches, and blocks of a page in the wrong order, which look like
   normal text and only the render shows.
3. Take reading order, sidebars, tables and diagrams from the render, and the
   exact wording from the text. Where a sidebar is scrambled, rebuild it from
   the render. If a render is too small to read, render that page again with
   `--dpi 110`.
4. Write the Markdown to a scratch file, then
   `pdf-read section put <book> <slug> <file>` and delete the scratch file. The
   slug is lowercase words joined by hyphens, named for the section
   (`travel-river-crossings`). `put` strips the book's patterns once more as a
   safety net.

### Markdown conventions

- `#` for the section title; the book's heading levels below it.
- An italic provenance line under the title: book, chapter, printed pages and
  PDF pages, and "Extracted for personal reference."
- `<!-- book p12 -->` where each printed page starts (use the label).
- Sidebars as block quotes with a bold title line:
  `> **Optional Rule**` then `> body`, placed after the paragraph they sit
  beside.
- Lists, numbered steps and tables as Markdown lists and tables.
- Maps, diagrams and art that carry information as one italic bracketed line:
  `*[Diagram: a flowchart of the turn in four steps ...]*`. Skip decorative art.
- Keep the book's wording. Fix only extraction damage (broken words, lost
  spacing, hyphenation at line ends). Don't summarize or paraphrase.
- Drop watermarks, running headers and footers, and bare page numbers, even if
  a strip pattern missed them. If `pdf-read info` lists a repeated line that is
  a watermark with no strip pattern, tell the user so the wrapper can add one.

## Answering

Answer from the cleaned section and cite printed pages (the label as
given, such as `p. B12`), with the PDF page in brackets when the label is `?`.
