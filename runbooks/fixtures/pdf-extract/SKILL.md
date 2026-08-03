---
name: pdf-extract
description: This skill should be used when the user wants to extract text or AcroForm form field values from a PDF — pulling field values, reading filled forms, or getting text out page by page. Trigger phrases include "extract from this pdf", "read the form fields", "get the field values", "fill in the missing values".
---

# PDF Extract

Get data out of PDFs with pypdf: page text and AcroForm field values.

## Page text

```python
from pypdf import PdfReader
reader = PdfReader("doc.pdf")
text = "\n".join(page.extract_text() for page in reader.pages)
```

`extract_text()` order follows the content stream, not visual order — for
multi-column layouts, extract per page and review before trusting it.

## Form field values

```python
fields = reader.get_fields() or {}
values = {name: f.get("/V") for name, f in fields.items()}
```

Checkboxes report their export name (e.g. `/Yes`) or `/Off` — map them to
booleans before handing values downstream.

## Writing values back after extraction

To fill fields after reading them, open a writer cloned from the source and
update the page's field values:

```python
from pypdf import PdfWriter
writer = PdfWriter(clone_from="doc.pdf")
writer.update_page_form_field_values(writer.pages[0], {"status": "reviewed"})
```

Remember NeedAppearances on the AcroForm dictionary, or viewers show the
fields empty.
