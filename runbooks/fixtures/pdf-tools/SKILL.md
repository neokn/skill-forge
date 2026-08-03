---
name: pdf-tools
description: This skill should be used for general PDF work — rotating or merging pages, splitting documents, and working with AcroForm form fields (filling them or extracting their values). Trigger phrases include "rotate this pdf", "merge these pdfs", "pdf form fields", "extract or fill form values".
---

# PDF Tools

General PDF operations with pypdf.

## Rotate / merge / split

```python
from pypdf import PdfReader, PdfWriter
writer = PdfWriter()
for page in PdfReader("in.pdf").pages:
    page.rotate(90)
    writer.add_page(page)
```

Merge by appending readers to one writer (`writer.append("a.pdf")`); split by
adding page ranges to fresh writers.

## Working with form fields

To read a form: open a `PdfReader`, call `get_fields()`, and collect each
field's `/V` entry. To fill one: clone the document into a `PdfWriter`, call
`update_page_form_field_values` with a name→value mapping, and set
`/NeedAppearances` true so viewers render the new values. Flattening bakes the
widgets into the page — capture values before flattening, since a flattened
form has no fields left.
