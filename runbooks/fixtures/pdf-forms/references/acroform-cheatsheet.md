# AcroForm cheatsheet

## Field types (`/FT`)

| /FT | Widget | Notes |
|-----|--------|-------|
| /Tx | Text field | `/V` is a string; multiline via field flag bit 13 |
| /Btn | Button | checkboxes and radios; `/V` is the export name, `/Off` when unset |
| /Ch | Choice | dropdowns and list boxes; `/Opt` holds the options |
| /Sig | Signature | never fill programmatically without a signing library |

## Flags worth checking (`/Ff`)

- bit 1: ReadOnly — writing `/V` is legal but viewers ignore edits
- bit 2: Required
- bit 13 (/Tx): Multiline

## NeedAppearances

Set `/AcroForm /NeedAppearances true` after filling, or viewers that trust
cached appearance streams (Preview, older Acrobat) show empty fields.
