---
name: pdf-forms
description: This skill should be used when the user wants to fill PDF AcroForm fields programmatically, read existing field values before filling, or flatten a filled form. Trigger phrases include "fill this pdf form", "AcroForm fields", "form field values", "flatten the pdf".
---

# PDF Forms

Fill AcroForm fields with pypdf. Filling without reading first, or flattening
before capturing values, are the two ways this always goes wrong.

## Read current values first

Before writing anything, capture what the form already holds:

```python
from pypdf import PdfReader
reader = PdfReader("form.pdf")
fields = reader.get_fields()          # {name: Field}
current = {k: v.get("/V") for k, v in fields.items()}
```

## Fill

```python
from pypdf import PdfWriter
writer = PdfWriter(clone_from="form.pdf")
writer.update_page_form_field_values(writer.pages[0], {"name": "Ada Lovelace"})
```

Set NeedAppearances or most viewers render the fields blank:

```python
from pypdf.generic import NameObject, BooleanObject
writer._root_object["/AcroForm"][NameObject("/NeedAppearances")] = BooleanObject(True)
```

## Flatten — only after values are captured

Flattening bakes widgets into page content and is irreversible. Never flatten
before extracting the current values; a flattened form has no fields left to
read. Field types and flag bits: `references/acroform-cheatsheet.md`.
