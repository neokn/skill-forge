---
name: docx-tables
description: This skill should be used when the user wants to build Word (.docx) documents containing complex tables — merged cells, repeated header rows, fixed column widths, or styled grids — with python-docx. Trigger phrases include "word doc with a table", "docx report with tables", "merge cells in a word table", "table formatting in docx".
---

# DOCX Tables

Build Word tables with python-docx. The traps below are the reason this skill
exists — python-docx's table API silently ignores half of what you set unless
the underlying XML is also adjusted.

## Creating the table

```python
from docx import Document
doc = Document()
table = doc.add_table(rows=1, cols=4)
table.style = "Light Grid Accent 1"
```

Always create the header row first and fill it before adding data rows —
`add_row()` clones formatting from the last existing row.

## Merged cells

Merge with `a.merge(b)` where `a` and `b` are the corner cells of the target
rectangle. Merge BEFORE writing text; merging afterwards concatenates the
cells' paragraphs and produces duplicate text.

## Repeating header rows

python-docx has no API for this. Set the `tblHeader` element directly:

```python
from docx.oxml.ns import qn
from docx.oxml import OxmlElement
tr_pr = table.rows[0]._tr.get_or_add_trPr()
tbl_header = OxmlElement("w:tblHeader")
tr_pr.append(tbl_header)
```

## Column widths

Setting `column.width` alone does nothing in most Word versions. Disable
autofit AND set the width on every cell of the column:

```python
table.autofit = False
for row in table.rows:
    row.cells[0].width = Inches(1.2)
