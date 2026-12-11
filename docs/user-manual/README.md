# User manual

`User-Manual.pdf` is the client-ready manual.

## Fill in the client details

1. Edit `details.json` (replace every value in square brackets).
2. From the project folder run `node docs/user-manual/build.mjs`.

## Changing the text

Edit `manual.html` and build again. Page numbers in the table of contents are stored in
`toc-pages.json`; if you add or remove enough text to move headings to other pages, update that file too.

Screenshots in `images/` use made-up sample data.
