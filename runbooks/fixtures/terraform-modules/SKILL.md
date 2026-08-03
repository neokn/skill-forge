---
name: terraform-modules
description: This skill should be used when the user asks to scaffold a new Terraform module using the modules/ and envs/ directory convention.
---

# Terraform Modules

Structure Terraform the way the platform team does: reusable modules under
`modules/`, one thin composition root per environment under `envs/`, remote
state in GCS.

## Layout

```
modules/<name>/
  main.tf        # resources only
  variables.tf   # every input, typed, with description
  outputs.tf     # every value another module/env may need
envs/<env>/
  main.tf        # calls modules, nothing else
  backend.tf     # GCS remote state
  terraform.tfvars
```

## Rules

- `envs/*/main.tf` contains only `module` blocks and provider config — never a
  bare `resource`. A resource an env needs is a module the team is missing.
- Pin module sources by version (`source = "git::...?ref=v1.4.0"`), never by
  branch.
- Remote state per env in GCS:

```hcl
terraform {
  backend "gcs" {
    bucket = "acme-tf-state"
    prefix = "orders/<env>"
  }
}
```

- Every variable gets a `type` and a `description`; every output a
  `description`. `terraform-docs markdown table` output goes into the module's
  README at review time.
- `terraform fmt -check` and `terraform validate` gate every PR.
